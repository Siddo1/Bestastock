import { useEffect, useState } from 'react'
import { Loader2, Plus } from 'lucide-react'
import { supabase, StockItem, Boutique, Product } from '../lib/supabase'
import { useAuth } from '../lib/auth'
import { logAudit } from '../lib/audit'
import { Modal } from './ui'
import { formatNumber } from '../lib/utils'

// Ligne à ajuster : `item` est null quand le produit n'a pas encore de stock dans cette boutique
export type AdjustTarget = {
  item: StockItem | null
  product: Product
  boutique: Boutique
  // Quantités du même produit dans les autres boutiques, affichées pour comparaison
  others?: { boutique: Boutique; quantity: number | null }[]
}

type Props = {
  target: AdjustTarget | null
  onClose: () => void
  // Appelé avec la ligne de stock enregistrée : la page la met à jour sur place, sans recharger
  onSaved: (saved: StockItem, wasNew: boolean) => void
}

export default function StockAdjustModal({ target, onClose, onSaved }: Props) {
  const { profile } = useAuth()
  const [newQty, setNewQty] = useState('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!target) return
    setNewQty(String(target.item?.quantity ?? 0))
    setReason('')
    setError(null)
  }, [target])

  const handleSave = async () => {
    if (!target) return
    const targetQty = Number(newQty)
    if (newQty.trim() === '' || !Number.isInteger(targetQty) || targetQty < 0) {
      setError('Saisissez une quantité entière positive.')
      return
    }
    const { item, product, boutique } = target
    const before = item?.quantity ?? 0
    setSaving(true)
    setError(null)

    let saved: StockItem
    if (item) {
      const { data: old } = await supabase.from('stock_items').select('*').eq('id', item.id).maybeSingle()
      const updatedAt = new Date().toISOString()
      const { error: upErr } = await supabase.from('stock_items').update({ quantity: targetQty, updated_at: updatedAt }).eq('id', item.id)
      if (upErr) { setError(upErr.message); setSaving(false); return }
      await logAudit('adjust_stock', 'stock_items', item.id, old, { ...old, quantity: targetQty })
      saved = { ...item, quantity: targetQty, updated_at: updatedAt }
    } else {
      const { data, error: insErr } = await supabase
        .from('stock_items')
        .insert({ product_id: product.id, boutique_id: boutique.id, quantity: targetQty })
        .select('*, product:products(*), boutique:boutiques(*)')
        .single()
      if (insErr || !data) { setError(insErr?.message ?? 'Erreur'); setSaving(false); return }
      saved = data as StockItem
      await logAudit('adjust_stock', 'stock_items', saved.id, null, saved)
    }

    if (targetQty !== before) {
      await supabase.from('stock_movements').insert({
        product_id: product.id,
        boutique_id: boutique.id,
        quantity: targetQty - before,
        movement_type: 'adjustment',
        notes: reason || 'Ajustage manuel',
        performed_by: profile?.id,
      })
    }

    setSaving(false)
    onSaved(saved, !item)
  }

  return (
    <Modal open={!!target} onClose={onClose} title={target?.item ? 'Ajuster le stock' : 'Ajouter au stock de la boutique'}>
      {target && (
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); handleSave() }}>
          <div className="bg-neutral-50 rounded-lg p-3">
            <p className="text-sm font-medium text-neutral-900">{target.product.name}</p>
            <p className="text-xs text-neutral-500">{target.boutique.name} • Stock actuel : {target.item?.quantity ?? 0}</p>
          </div>
          {target.others && target.others.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {target.others.map(({ boutique, quantity }) => (
                <span key={boutique.id} className="text-xs text-neutral-500 bg-white border border-neutral-200 rounded-md px-2 py-1">
                  {boutique.name} : <span className="font-semibold text-neutral-700">{quantity === null ? '—' : formatNumber(quantity)}</span>
                </span>
              ))}
            </div>
          )}
          <div>
            <label className="label">Nouvelle quantité</label>
            <input type="number" min="0" step="1" className="input" value={newQty} onChange={(e) => setNewQty(e.target.value)} autoFocus />
          </div>
          <div>
            <label className="label">Raison (optionnel)</label>
            <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Casse, perte, inventaire…" />
          </div>
          {error && <div className="text-sm text-error-600 bg-error-50 border border-error-200 rounded-lg p-3">{error}</div>}
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" className="btn-secondary" onClick={onClose}>Annuler</button>
            <button type="submit" className="btn-primary" disabled={saving}>
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : target.item ? null : <Plus className="w-4 h-4" />}
              Enregistrer
            </button>
          </div>
        </form>
      )}
    </Modal>
  )
}
