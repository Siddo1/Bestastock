import { useEffect, useState, useMemo } from 'react'
import { Boxes, Search, AlertTriangle, Edit, Plus, Loader2 } from 'lucide-react'
import { supabase, StockItem, Boutique, Product } from '../lib/supabase'
import { useAuth } from '../lib/auth'
import { PageHeader, Spinner, EmptyState, Badge, Modal } from '../components/ui'
import { formatXOF, formatNumber, cn } from '../lib/utils'
import { logAudit } from '../lib/audit'

// Ligne en cours d'ajustement : `item` est null quand le produit n'a pas encore de stock dans cette boutique
type AdjustTarget = { item: StockItem | null; product: Product; boutique: Boutique }

type ProductRow = { product: Product; cells: Record<string, StockItem> }

const normalize = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
const byName = (a: string, b: string) => a.localeCompare(b, 'fr', { sensitivity: 'base', numeric: true })

const isLowItem = (s: StockItem) => s.quantity <= s.reorder_threshold

export default function Stock() {
  const { profile } = useAuth()
  const isAdmin = profile?.role === 'admin'
  const canModify = isAdmin || profile?.can_modify_stock
  const [loading, setLoading] = useState(true)
  const [stockItems, setStockItems] = useState<StockItem[]>([])
  const [boutiques, setBoutiques] = useState<Boutique[]>([])
  const [search, setSearch] = useState('')
  const [boutiqueFilter, setBoutiqueFilter] = useState('')
  const [lowOnly, setLowOnly] = useState(false)
  const [adjust, setAdjust] = useState<AdjustTarget | null>(null)
  const [newQty, setNewQty] = useState('')
  const [adjustReason, setAdjustReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [adjustError, setAdjustError] = useState<string | null>(null)
  const [flashKey, setFlashKey] = useState<string | null>(null)

  useEffect(() => { load() }, [])

  // Chargement initial uniquement : après un ajustement on met à jour la ligne sur place,
  // sans recharger la page, pour que la liste ne bouge pas et que le défilement soit conservé.
  const load = async () => {
    setLoading(true)
    let query = supabase.from('stock_items').select('*, product:products(*), boutique:boutiques(*)')
    if (!isAdmin && profile?.boutique_id) {
      query = query.eq('boutique_id', profile.boutique_id)
    }
    const [{ data }, { data: bData }] = await Promise.all([
      query,
      supabase.from('boutiques').select('*').eq('is_active', true).order('name'),
    ])
    setStockItems((data as StockItem[]) ?? [])
    setBoutiques((bData as Boutique[]) ?? [])
    setLoading(false)
  }

  // Vue côte à côte (un produit par ligne, une colonne par boutique) pour l'admin sur « Toutes boutiques »
  const sideBySide = isAdmin && !boutiqueFilter

  const matchesSearch = useMemo(() => {
    const terms = normalize(search.trim()).split(/\s+/).filter(Boolean)
    return (p: Product | undefined) => {
      if (terms.length === 0) return true
      if (!p) return false
      const haystack = normalize(`${p.name} ${p.sku} ${p.barcode ?? ''}`)
      return terms.every((t) => haystack.includes(t))
    }
  }, [search])

  // Colonnes de la vue côte à côte : boutiques actives, plus toute boutique présente dans le stock
  const columns = useMemo(() => {
    const map = new Map(boutiques.map((b) => [b.id, b]))
    for (const s of stockItems) if (s.boutique && !map.has(s.boutique_id)) map.set(s.boutique_id, s.boutique)
    return [...map.values()].sort((a, b) => byName(a.name, b.name))
  }, [boutiques, stockItems])

  // Vue liste (une boutique) : ordre fixe par nom de produit, jamais par date de modification
  const filteredItems = useMemo(() => {
    return stockItems
      .filter((s) => {
        const matchBoutique = !boutiqueFilter || s.boutique_id === boutiqueFilter
        const matchLow = !lowOnly || isLowItem(s)
        return matchBoutique && matchLow && matchesSearch(s.product)
      })
      .sort((a, b) => byName(a.product?.name ?? '', b.product?.name ?? '') || byName(a.boutique?.name ?? '', b.boutique?.name ?? ''))
  }, [stockItems, boutiqueFilter, lowOnly, matchesSearch])

  // Vue côte à côte : regroupe les lignes de stock par produit
  const rows = useMemo(() => {
    const byProduct = new Map<string, ProductRow>()
    for (const s of stockItems) {
      if (!s.product) continue
      let row = byProduct.get(s.product_id)
      if (!row) { row = { product: s.product, cells: {} }; byProduct.set(s.product_id, row) }
      row.cells[s.boutique_id] = s
    }
    return [...byProduct.values()]
      .filter((r) => matchesSearch(r.product) && (!lowOnly || Object.values(r.cells).some(isLowItem)))
      .sort((a, b) => byName(a.product.name, b.product.name))
  }, [stockItems, lowOnly, matchesSearch])

  const visibleItems = useMemo(
    () => (sideBySide ? rows.flatMap((r) => Object.values(r.cells)) : filteredItems),
    [sideBySide, rows, filteredItems],
  )
  const totalValue = useMemo(() => visibleItems.reduce((sum, s) => sum + s.quantity * Number(s.product?.purchase_price ?? 0), 0), [visibleItems])
  const totalQty = useMemo(() => visibleItems.reduce((sum, s) => sum + s.quantity, 0), [visibleItems])

  const openAdjust = (target: AdjustTarget) => {
    setAdjust(target)
    setNewQty(String(target.item?.quantity ?? 0))
    setAdjustReason('')
    setAdjustError(null)
  }

  const handleAdjust = async () => {
    if (!adjust) return
    const targetQty = Number(newQty)
    if (newQty.trim() === '' || !Number.isInteger(targetQty) || targetQty < 0) {
      setAdjustError('Saisissez une quantité entière positive.')
      return
    }
    const { item, product, boutique } = adjust
    const before = item?.quantity ?? 0
    setSaving(true)
    setAdjustError(null)

    let saved: StockItem
    if (item) {
      const { data: old } = await supabase.from('stock_items').select('*').eq('id', item.id).maybeSingle()
      const updatedAt = new Date().toISOString()
      const { error } = await supabase.from('stock_items').update({ quantity: targetQty, updated_at: updatedAt }).eq('id', item.id)
      if (error) { setAdjustError(error.message); setSaving(false); return }
      await logAudit('adjust_stock', 'stock_items', item.id, old, { ...old, quantity: targetQty })
      saved = { ...item, quantity: targetQty, updated_at: updatedAt }
    } else {
      const { data, error } = await supabase
        .from('stock_items')
        .insert({ product_id: product.id, boutique_id: boutique.id, quantity: targetQty })
        .select('*, product:products(*), boutique:boutiques(*)')
        .single()
      if (error || !data) { setAdjustError(error?.message ?? 'Erreur'); setSaving(false); return }
      saved = data as StockItem
      await logAudit('adjust_stock', 'stock_items', saved.id, null, saved)
    }

    if (targetQty !== before) {
      await supabase.from('stock_movements').insert({
        product_id: product.id,
        boutique_id: boutique.id,
        quantity: targetQty - before,
        movement_type: 'adjustment',
        notes: adjustReason || 'Ajustage manuel',
        performed_by: profile?.id,
      })
    }

    // Mise à jour sur place : le produit garde sa position dans la liste
    setStockItems((prev) => (item ? prev.map((s) => (s.id === item.id ? saved : s)) : [...prev, saved]))
    const key = `${product.id}:${boutique.id}`
    setFlashKey(key)
    setTimeout(() => setFlashKey((k) => (k === key ? null : k)), 1500)
    setSaving(false)
    setAdjust(null)
  }

  if (loading) return <Spinner lg />

  const statusBadge = (s: StockItem) =>
    s.quantity === 0 ? <Badge variant="error">Rupture</Badge> : isLowItem(s) ? <Badge variant="warning">Bas</Badge> : <Badge variant="success">OK</Badge>

  const qtyColor = (s: StockItem) =>
    s.quantity === 0 ? 'text-error-600' : isLowItem(s) ? 'text-warning-600' : 'text-neutral-900'

  const isEmpty = sideBySide ? rows.length === 0 : filteredItems.length === 0

  return (
    <div>
      <PageHeader
        title="Stock"
        subtitle={`${formatNumber(totalQty)} unités — Valeur: ${formatXOF(totalValue)}`}
      />

      <div className="card p-4 mb-4">
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-[18px] h-[18px] text-neutral-400" />
            <input type="text" placeholder="Rechercher un produit…" title="Nom, référence ou code-barres" value={search} onChange={(e) => setSearch(e.target.value)} className="input pl-10" />
          </div>
          {isAdmin && (
            <select value={boutiqueFilter} onChange={(e) => setBoutiqueFilter(e.target.value)} className="input sm:w-48">
              <option value="">Toutes boutiques (côte à côte)</option>
              {boutiques.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          )}
          <button
            className={`btn ${lowOnly ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => setLowOnly(!lowOnly)}
          >
            <AlertTriangle className="w-4 h-4" /> Stock bas
          </button>
        </div>
      </div>

      {isEmpty ? (
        <div className="card"><EmptyState icon={<Boxes className="w-7 h-7" />} title="Aucun stock" description="Aucun article ne correspond à vos filtres." /></div>
      ) : sideBySide ? (
        <div className="card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-neutral-50 border-b border-neutral-200">
                  <th className="text-left text-xs font-semibold text-neutral-500 uppercase px-4 py-3 sticky left-0 bg-neutral-50 z-10">Produit</th>
                  {columns.map((b) => (
                    <th key={b.id} className="text-center text-xs font-semibold text-neutral-500 uppercase px-3 py-3 min-w-[96px]">{b.name}</th>
                  ))}
                  <th className="text-right text-xs font-semibold text-neutral-500 uppercase px-4 py-3">Total</th>
                  <th className="text-right text-xs font-semibold text-neutral-500 uppercase px-4 py-3 hidden lg:table-cell">Valeur</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {rows.map(({ product, cells }) => {
                  const rowItems = Object.values(cells)
                  const rowQty = rowItems.reduce((sum, s) => sum + s.quantity, 0)
                  const rowValue = rowQty * Number(product.purchase_price ?? 0)
                  return (
                    <tr key={product.id} className="table-row">
                      <td className="px-4 py-2 sticky left-0 bg-white z-10">
                        <p className="text-sm font-medium text-neutral-900">{product.name}</p>
                        <p className="text-xs text-neutral-500 font-mono">{product.sku}</p>
                      </td>
                      {columns.map((b) => {
                        const s = cells[b.id]
                        const key = `${product.id}:${b.id}`
                        const flash = flashKey === key
                        const content = s ? (
                          <>
                            <span className={cn('block text-sm font-semibold', qtyColor(s))}>{formatNumber(s.quantity)}</span>
                            <span className="block text-[11px] text-neutral-400">seuil {s.reorder_threshold}</span>
                          </>
                        ) : (
                          <span className="block text-sm text-neutral-300">—</span>
                        )
                        return (
                          <td key={b.id} className="px-2 py-2 text-center">
                            {canModify ? (
                              <button
                                type="button"
                                onClick={() => openAdjust({ item: s ?? null, product, boutique: b })}
                                title={`Ajuster ${product.name} — ${b.name}`}
                                className={cn(
                                  'w-full min-w-[72px] rounded-lg px-2 py-1.5 border transition-colors',
                                  flash ? 'border-success-300 bg-success-50' : 'border-transparent hover:border-primary-200 hover:bg-primary-50',
                                )}
                              >
                                {content}
                              </button>
                            ) : content}
                          </td>
                        )
                      })}
                      <td className="px-4 py-2 text-right text-sm font-semibold text-neutral-900">{formatNumber(rowQty)}</td>
                      <td className="px-4 py-2 text-right text-sm text-neutral-600 hidden lg:table-cell">{formatXOF(rowValue)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {canModify && (
            <p className="px-4 py-2 text-xs text-neutral-400 border-t border-neutral-100">Cliquez sur une quantité pour l'ajuster. « — » : produit absent de cette boutique.</p>
          )}
        </div>
      ) : (
        <div className="card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-neutral-50 border-b border-neutral-200">
                  <th className="text-left text-xs font-semibold text-neutral-500 uppercase px-4 py-3">Produit</th>
                  {isAdmin && <th className="text-left text-xs font-semibold text-neutral-500 uppercase px-4 py-3 hidden md:table-cell">Boutique</th>}
                  <th className="text-right text-xs font-semibold text-neutral-500 uppercase px-4 py-3">Quantité</th>
                  <th className="text-right text-xs font-semibold text-neutral-500 uppercase px-4 py-3 hidden sm:table-cell">Seuil</th>
                  <th className="text-right text-xs font-semibold text-neutral-500 uppercase px-4 py-3 hidden lg:table-cell">Valeur</th>
                  <th className="text-center text-xs font-semibold text-neutral-500 uppercase px-4 py-3">Statut</th>
                  {canModify && <th className="px-4 py-3"></th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {filteredItems.map((s) => {
                  const value = s.quantity * Number(s.product?.purchase_price ?? 0)
                  const flash = flashKey === `${s.product_id}:${s.boutique_id}`
                  return (
                    <tr key={s.id} className={cn('table-row transition-colors', flash && 'bg-success-50')}>
                      <td className="px-4 py-3">
                        <p className="text-sm font-medium text-neutral-900">{s.product?.name}</p>
                        <p className="text-xs text-neutral-500 font-mono">{s.product?.sku}</p>
                      </td>
                      {isAdmin && <td className="px-4 py-3 hidden md:table-cell text-sm text-neutral-600">{s.boutique?.name}</td>}
                      <td className="px-4 py-3 text-right text-sm font-semibold text-neutral-900">{formatNumber(s.quantity)}</td>
                      <td className="px-4 py-3 text-right text-sm text-neutral-500 hidden sm:table-cell">{s.reorder_threshold}</td>
                      <td className="px-4 py-3 text-right text-sm text-neutral-600 hidden lg:table-cell">{formatXOF(value)}</td>
                      <td className="px-4 py-3 text-center">{statusBadge(s)}</td>
                      {canModify && (
                        <td className="px-4 py-3 text-right">
                          <button
                            onClick={() => s.product && s.boutique && openAdjust({ item: s, product: s.product, boutique: s.boutique })}
                            className="text-neutral-400 hover:text-primary-600 p-1.5 rounded-lg hover:bg-primary-50"
                            aria-label={`Ajuster ${s.product?.name ?? ''}`}
                          >
                            <Edit className="w-4 h-4" />
                          </button>
                        </td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <Modal open={!!adjust} onClose={() => setAdjust(null)} title={adjust?.item ? 'Ajuster le stock' : 'Ajouter au stock de la boutique'}>
        {adjust && (
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); handleAdjust() }}>
            <div className="bg-neutral-50 rounded-lg p-3">
              <p className="text-sm font-medium text-neutral-900">{adjust.product.name}</p>
              <p className="text-xs text-neutral-500">{adjust.boutique.name} • Stock actuel : {adjust.item?.quantity ?? 0}</p>
            </div>
            {sideBySide && (
              <div className="flex flex-wrap gap-2">
                {columns.filter((b) => b.id !== adjust.boutique.id).map((b) => {
                  const other = stockItems.find((s) => s.product_id === adjust.product.id && s.boutique_id === b.id)
                  return (
                    <span key={b.id} className="text-xs text-neutral-500 bg-white border border-neutral-200 rounded-md px-2 py-1">
                      {b.name} : <span className="font-semibold text-neutral-700">{other ? formatNumber(other.quantity) : '—'}</span>
                    </span>
                  )
                })}
              </div>
            )}
            <div>
              <label className="label">Nouvelle quantité</label>
              <input type="number" min="0" step="1" className="input" value={newQty} onChange={(e) => setNewQty(e.target.value)} autoFocus />
            </div>
            <div>
              <label className="label">Raison (optionnel)</label>
              <input className="input" value={adjustReason} onChange={(e) => setAdjustReason(e.target.value)} placeholder="Casse, perte, inventaire…" />
            </div>
            {adjustError && <div className="text-sm text-error-600 bg-error-50 border border-error-200 rounded-lg p-3">{adjustError}</div>}
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className="btn-secondary" onClick={() => setAdjust(null)}>Annuler</button>
              <button type="submit" className="btn-primary" disabled={saving}>
                {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : adjust.item ? null : <Plus className="w-4 h-4" />}
                Enregistrer
              </button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  )
}
