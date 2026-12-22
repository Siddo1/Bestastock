import { useEffect, useState, useMemo } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { Plus, Search, Package, Pencil, Trash2, Loader2 } from 'lucide-react'
import { supabase, Product, Category, Boutique, StockItem } from '../lib/supabase'
import { useAuth } from '../lib/auth'
import { logAudit } from '../lib/audit'
import { PageHeader, Spinner, EmptyState, Badge, ConfirmDialog } from '../components/ui'
import StockAdjustModal, { AdjustTarget } from '../components/StockAdjustModal'
import { formatXOF, formatNumber, cn } from '../lib/utils'

// Recherche, filtre et position de défilement mémorisés au moment d'ouvrir le formulaire
// produit, pour retrouver la liste exactement où on l'a laissée au retour.
// `pending` limite la restauration à ce retour : une visite normale repart en haut.
const LIST_STATE_KEY = 'products-list-state'
type ListState = { search: string; categoryFilter: string; scrollY: number; pending: boolean }

// Lecture sans effet de bord (l'affichage peut être rejoué) ; l'effacement se fait après montage
const readListState = (): Partial<ListState> => {
  try {
    const state = JSON.parse(sessionStorage.getItem(LIST_STATE_KEY) ?? '{}') as Partial<ListState>
    return state.pending ? state : {}
  } catch { return {} }
}
const clearListState = () => {
  try { sessionStorage.removeItem(LIST_STATE_KEY) } catch { /* stockage indisponible */ }
}
const writeListState = (state: ListState) => {
  try { sessionStorage.setItem(LIST_STATE_KEY, JSON.stringify(state)) } catch { /* stockage indisponible */ }
}

const normalize = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()

export default function Products() {
  const { profile } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const highlightId = (location.state as { highlight?: string } | null)?.highlight ?? null
  const isAdmin = profile?.role === 'admin'
  const canModify = isAdmin || profile?.can_modify_stock
  const [restore] = useState(readListState)
  const [loading, setLoading] = useState(true)
  const [products, setProducts] = useState<Product[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const [boutiques, setBoutiques] = useState<Boutique[]>([])
  const [stockItems, setStockItems] = useState<StockItem[]>([])
  const [search, setSearch] = useState(restore.search ?? '')
  const [categoryFilter, setCategoryFilter] = useState(restore.categoryFilter ?? '')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [adjust, setAdjust] = useState<AdjustTarget | null>(null)
  const [flashKey, setFlashKey] = useState<string | null>(highlightId)

  useEffect(() => {
    clearListState()
    load()
  }, [])

  const load = async () => {
    setLoading(true)
    const [p, c, b, s] = await Promise.all([
      supabase.from('products').select('*, category:categories(*), supplier:suppliers(*)').order('name'),
      supabase.from('categories').select('*').order('name'),
      supabase.from('boutiques').select('*').eq('is_active', true).order('name'),
      supabase.from('stock_items').select('*'),
    ])
    setProducts((p.data as Product[]) ?? [])
    setCategories((c.data as Category[]) ?? [])
    setBoutiques((b.data as Boutique[]) ?? [])
    setStockItems((s.data as StockItem[]) ?? [])
    setLoading(false)
  }

  // Au retour du formulaire : on revient à la même position, et le produit modifié
  // est surligné (et ramené à l'écran s'il n'y est plus, par exemple après un renommage).
  useEffect(() => {
    if (loading) return
    if (restore.scrollY) window.scrollTo(0, restore.scrollY)
    if (highlightId) {
      const row = document.querySelector(`[data-product-row="${highlightId}"]`)
      if (row) {
        const r = row.getBoundingClientRect()
        if (r.top < 80 || r.bottom > window.innerHeight) row.scrollIntoView({ block: 'center' })
      }
      // Le surlignage ne doit pas revenir si on recharge la page
      navigate(location.pathname, { replace: true, state: null })
      const t = setTimeout(() => setFlashKey((k) => (k === highlightId ? null : k)), 2000)
      return () => clearTimeout(t)
    }
  }, [loading])

  const rememberPosition = () => writeListState({ search, categoryFilter, scrollY: window.scrollY, pending: true })

  // Colonnes de stock : toutes les boutiques pour l'admin, la sienne pour un gérant
  const stockColumns = useMemo(
    () => (isAdmin ? boutiques : boutiques.filter((b) => b.id === profile?.boutique_id)),
    [boutiques, isAdmin, profile?.boutique_id],
  )

  const stockByProduct = useMemo(() => {
    const map = new Map<string, Record<string, StockItem>>()
    for (const s of stockItems) {
      if (!map.has(s.product_id)) map.set(s.product_id, {})
      map.get(s.product_id)![s.boutique_id] = s
    }
    return map
  }, [stockItems])

  // Ordre fixe par nom (tel que chargé) : un produit modifié ne change pas de place
  const filtered = useMemo(() => {
    const terms = normalize(search.trim()).split(/\s+/).filter(Boolean)
    return products.filter((p) => {
      const haystack = normalize(`${p.name} ${p.sku} ${p.barcode ?? ''}`)
      const matchSearch = terms.every((t) => haystack.includes(t))
      const matchCat = !categoryFilter || p.category_id === categoryFilter
      return matchSearch && matchCat
    })
  }, [products, search, categoryFilter])

  const toggleOne = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  const allShownSelected = filtered.length > 0 && filtered.every((p) => selected.has(p.id))
  const toggleAll = () => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (allShownSelected) filtered.forEach((p) => next.delete(p.id))
      else filtered.forEach((p) => next.add(p.id))
      return next
    })
  }

  const handleBulkDelete = async () => {
    setDeleting(true)
    setNotice(null)
    const ids = [...selected]
    const deleted: string[] = []
    let failed = 0
    for (const id of ids) {
      const { data: old } = await supabase.from('products').select('*').eq('id', id).maybeSingle()
      const { error } = await supabase.from('products').delete().eq('id', id)
      if (error) { failed++; continue }
      await logAudit('delete', 'products', id, old, null)
      deleted.push(id)
    }
    // Retrait sur place, sans recharger : la liste reste à la même position
    const gone = new Set(deleted)
    setProducts((prev) => prev.filter((p) => !gone.has(p.id)))
    setStockItems((prev) => prev.filter((s) => !gone.has(s.product_id)))
    setDeleting(false)
    setSelected(new Set())
    setNotice(
      failed > 0
        ? `${deleted.length} produit(s) supprimé(s). ${failed} non supprimé(s) (liés à des ventes/achats).`
        : `${deleted.length} produit(s) supprimé(s).`
    )
  }

  const openAdjust = (product: Product, boutique: Boutique) => {
    const cells = stockByProduct.get(product.id) ?? {}
    setAdjust({
      item: cells[boutique.id] ?? null,
      product,
      boutique,
      others: stockColumns.filter((b) => b.id !== boutique.id).map((b) => ({ boutique: b, quantity: cells[b.id]?.quantity ?? null })),
    })
  }

  const handleStockSaved = (savedItem: StockItem, wasNew: boolean) => {
    setStockItems((prev) => (wasNew ? [...prev, savedItem] : prev.map((s) => (s.id === savedItem.id ? savedItem : s))))
    const key = `${savedItem.product_id}:${savedItem.boutique_id}`
    setFlashKey(key)
    setTimeout(() => setFlashKey((k) => (k === key ? null : k)), 1500)
    setAdjust(null)
  }

  if (loading) return <Spinner lg />

  return (
    <div>
      <PageHeader
        title="Produits"
        subtitle={`${products.length} produit${products.length > 1 ? 's' : ''} au catalogue`}
        actions={
          canModify && (
            <Link to="/products/new" onClick={rememberPosition} className="btn-primary">
              <Plus className="w-4 h-4" /> Nouveau produit
            </Link>
          )
        }
      />

      <div className="card p-4 mb-4">
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-[18px] h-[18px] text-neutral-400" />
            <input
              type="text"
              placeholder="Rechercher un produit…"
              title="Nom, SKU ou code-barres"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="input pl-10"
            />
          </div>
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="input sm:w-56"
          >
            <option value="">Toutes catégories</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
      </div>

      {notice && (
        <div className="mb-4 text-sm text-neutral-700 bg-primary-50 border border-primary-200 rounded-lg px-4 py-3 flex items-center justify-between">
          <span>{notice}</span>
          <button onClick={() => setNotice(null)} className="text-neutral-400 hover:text-neutral-700">✕</button>
        </div>
      )}

      {isAdmin && selected.size > 0 && (
        <div className="mb-4 flex items-center justify-between bg-neutral-900 text-white rounded-lg px-4 py-2.5 animate-fade-in">
          <span className="text-sm font-medium">{selected.size} produit(s) sélectionné(s)</span>
          <div className="flex items-center gap-2">
            <button onClick={() => setSelected(new Set())} className="text-sm text-neutral-300 hover:text-white px-2">Annuler</button>
            <button onClick={() => setConfirmOpen(true)} disabled={deleting} className="btn-danger text-sm py-1.5">
              {deleting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />} Supprimer la sélection
            </button>
          </div>
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={<Package className="w-7 h-7" />}
            title="Aucun produit trouvé"
            description={canModify ? 'Ajoutez votre premier produit au catalogue.' : undefined}
            action={canModify && <Link to="/products/new" onClick={rememberPosition} className="btn-primary"><Plus className="w-4 h-4" /> Ajouter</Link>}
          />
        </div>
      ) : (
        <div className="card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-neutral-50 border-b border-neutral-200">
                  {isAdmin && (
                    <th className="px-4 py-3 w-10">
                      <input type="checkbox" className="w-4 h-4 accent-primary-500 cursor-pointer" checked={allShownSelected} onChange={toggleAll} />
                    </th>
                  )}
                  <th className="text-left text-xs font-semibold text-neutral-500 uppercase tracking-wider px-4 py-3">Produit</th>
                  <th className="text-left text-xs font-semibold text-neutral-500 uppercase tracking-wider px-4 py-3 hidden xl:table-cell">Catégorie</th>
                  <th className="text-right text-xs font-semibold text-neutral-500 uppercase tracking-wider px-4 py-3">Prix achat</th>
                  <th className="text-right text-xs font-semibold text-neutral-500 uppercase tracking-wider px-4 py-3">Prix vente</th>
                  <th className="text-right text-xs font-semibold text-neutral-500 uppercase tracking-wider px-4 py-3 hidden xl:table-cell">Marge</th>
                  {stockColumns.map((b) => (
                    <th key={b.id} className="text-center text-xs font-semibold text-neutral-500 uppercase tracking-wider px-2 py-3 min-w-[84px]" title={`Stock — ${b.name}`}>{b.name}</th>
                  ))}
                  {canModify && <th className="px-4 py-3"></th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {filtered.map((p) => {
                  const margin = Number(p.sale_price) - Number(p.purchase_price)
                  const marginPct = Number(p.purchase_price) > 0 ? (margin / Number(p.purchase_price)) * 100 : 0
                  const cells = stockByProduct.get(p.id) ?? {}
                  return (
                    <tr
                      key={p.id}
                      data-product-row={p.id}
                      className={cn('table-row transition-colors duration-700', selected.has(p.id) && 'bg-primary-50/50', flashKey === p.id && 'bg-success-50')}
                    >
                      {isAdmin && (
                        <td className="px-4 py-3">
                          <input type="checkbox" className="w-4 h-4 accent-primary-500 cursor-pointer" checked={selected.has(p.id)} onChange={() => toggleOne(p.id)} />
                        </td>
                      )}
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-3">
                          <div className="w-10 h-10 rounded-lg bg-neutral-100 flex items-center justify-center shrink-0 overflow-hidden">
                            {p.photos?.[0] ? (
                              <img src={p.photos[0]} alt={p.name} className="w-full h-full object-cover" />
                            ) : (
                              <Package className="w-5 h-5 text-neutral-400" />
                            )}
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-neutral-900 truncate">{p.name}</p>
                            <p className="text-xs text-neutral-500 font-mono">{p.sku}</p>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3 hidden xl:table-cell">
                        {p.category ? <Badge variant="primary">{p.category.name}</Badge> : <span className="text-sm text-neutral-400">—</span>}
                      </td>
                      <td className="px-4 py-3 text-right text-sm text-neutral-600 whitespace-nowrap">{formatXOF(Number(p.purchase_price))}</td>
                      <td className="px-4 py-3 text-right text-sm font-semibold text-neutral-900 whitespace-nowrap">{formatXOF(Number(p.sale_price))}</td>
                      <td className="px-4 py-3 text-right hidden xl:table-cell whitespace-nowrap">
                        <span className="text-sm text-success-600 font-medium">+{formatXOF(margin)}</span>
                        <span className="text-xs text-neutral-400 ml-1">({marginPct.toFixed(0)}%)</span>
                      </td>
                      {stockColumns.map((b) => {
                        const s = cells[b.id]
                        const flash = flashKey === `${p.id}:${b.id}`
                        const color = !s ? 'text-neutral-300' : s.quantity === 0 ? 'text-error-600' : s.quantity <= s.reorder_threshold ? 'text-warning-600' : 'text-neutral-900'
                        const content = <span className={cn('text-sm font-semibold', color)}>{s ? formatNumber(s.quantity) : '—'}</span>
                        return (
                          <td key={b.id} className="px-2 py-2 text-center">
                            {canModify ? (
                              <button
                                type="button"
                                onClick={() => openAdjust(p, b)}
                                title={`Ajuster le stock — ${b.name}`}
                                className={cn(
                                  'w-full min-w-[56px] rounded-lg px-2 py-1.5 border transition-colors',
                                  flash ? 'border-success-300 bg-success-50' : 'border-transparent hover:border-primary-200 hover:bg-primary-50',
                                )}
                              >
                                {content}
                              </button>
                            ) : content}
                          </td>
                        )
                      })}
                      {canModify && (
                        <td className="px-4 py-3 text-right">
                          <Link to={`/products/${p.id}/edit`} onClick={rememberPosition} className="text-neutral-400 hover:text-primary-600 p-1.5 rounded-lg hover:bg-primary-50 inline-flex" aria-label={`Modifier ${p.name}`}>
                            <Pencil className="w-4 h-4" />
                          </Link>
                        </td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {canModify && stockColumns.length > 0 && (
            <p className="px-4 py-2 text-xs text-neutral-400 border-t border-neutral-100">Cliquez sur une quantité de stock pour l'ajuster. « — » : produit absent de cette boutique.</p>
          )}
        </div>
      )}

      <StockAdjustModal target={adjust} onClose={() => setAdjust(null)} onSaved={handleStockSaved} />

      <ConfirmDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={handleBulkDelete}
        title={`Supprimer ${selected.size} produit(s) ?`}
        message="Les produits sélectionnés et leur stock associé seront définitivement supprimés. Cette action est irréversible."
        confirmLabel="Supprimer"
        danger
      />
    </div>
  )
}
