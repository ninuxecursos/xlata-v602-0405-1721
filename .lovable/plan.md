## Diagnóstico revisado

### Problema 1 — Total errado no comprovante (reimpressão)
A reimpressão lê `order.total` direto do banco. Quando o pedido foi salvo com um total dessincronizado dos itens (por race entre `addItemToOrder` e `autoSaveSessionData`, ou itens duplicados na sessão restaurada), o comprovante imprime esse `total` divergente — exatamente o caso da foto (R$ 9,04 mostrado vs R$ 18,08 somando os itens).

**Importante (esclarecimento do usuário):** itens repetidos com mesmo nome/preço e pesos diferentes são totalmente válidos e devem ser somados normalmente. Portanto **não** vou deduplicar itens — a correção certa é garantir que `order.total` salvo seja sempre `Σ items[i].total`, e que a reimpressão exiba exatamente os itens e o total armazenados (sem qualquer transformação).

### Problema 2 — Histórico mostra "0 itens" mesmo com Total > 0
O `OrderHistoryModal.tsx` faz uma query única com embed aninhado:

```ts
supabase.from('orders').select(`*, order_items(*)`).eq('user_id', user.id)
```

Sem `.range()`/paginação, o PostgREST aplica o limite padrão de 1000 linhas considerando a expansão dos relacionamentos. Em contas com volume alto (a foto mostra "1000 pedidos"), boa parte dos pedidos vem com `order_items` como array vazio — daí o "0" na coluna Itens, com o `total` correto (que vem da própria linha do pedido).

Há também um caso secundário: itens antigos podem ter sido inseridos sem `user_id` (RLS exige `user_id = auth.uid()` em `order_items`), ficando invisíveis. Precisa de migração para preencher `user_id` nesses órfãos.

## Mudanças

### 1. `src/utils/supabaseStorage.ts` — `saveOrder` consistente
Antes de montar `orderData`, recomputar:

```ts
const recomputedTotal = order.items.reduce((s, i) => s + (Number(i.total) || 0), 0);
const orderData = { ..., total: recomputedTotal };
```

E também usar `recomputedTotal` no lançamento de `cash_transactions` (linha 349) e no retorno de `order.total` que volta para a UI. Isso elimina a divergência na origem para todos os pedidos novos.

### 2. `src/pages/Index.tsx` — finalização
Em `handleCompleteOrder` (linha ~1144), montar `validatedOrder` com `total: recomputedTotal` calculado de `activeOrder.items`. Garante que a transação de caixa, o log do funcionário e o registro persistido fiquem alinhados.

Mesma recomputação nos pontos onde `total` é incrementado (`addItemToOrder` ~725, `handleVendaAvulsa` ~821, `handleDeleteOrderItem` ~862): trocar `activeOrder.total ± newItem.total` por `updatedItems.reduce(...)`. Isso elimina drift cumulativo causado por states stale.

Repetir a mesma correção em `src/hooks/usePDVPerformance.ts` (linhas 111, 144) e `src/hooks/usePDVUltraPerformance.ts` (linhas 102, 135).

### 3. Comprovantes — fonte de verdade = itens
Em `OrderCompletionModal.tsx`, `ReceiptPrintModal.tsx` e `ReprintReceiptModal.tsx`:
- Adicionar `const computedTotal = order.items.reduce((s, i) => s + (Number(i.total) || 0), 0);`
- Substituir `order.total.toFixed(2)` por `computedTotal.toFixed(2)` em **todas** as exibições do total (HTML de impressão e preview React).
- **Não** deduplicar itens. Um mesmo material pode aparecer várias linhas com pesos diferentes.

Resultado: a reimpressão sempre mostra o total que bate com a soma da coluna "Total" exibida no próprio recibo, mesmo para pedidos antigos com `orders.total` divergente no banco.

### 4. `src/components/OrderHistoryModal.tsx` — buscar itens corretamente
Reescrever `loadOrderHistory` em duas etapas, com paginação:

a) Buscar pedidos paginados (range de 1000 em 1000) sem o embed `order_items`.

b) Para a página atualmente exibida (apenas os ~20 pedidos da view) buscar itens em lote:
```ts
const ids = pageOrders.map(o => o.id);
const { data: itemsData } = await supabase
  .from('order_items')
  .select('order_id, material_id, material_name, quantity, price, total, tara')
  .in('order_id', ids);
```
e agrupar por `order_id`. Isso elimina o problema do embed truncado e melhora performance (não carrega itens de pedidos fora da página).

c) Para a contagem da coluna "Itens", usar o tamanho do array carregado para a página corrente. Para listas inteiras, opcionalmente buscar `count` agregado via RPC. (Por simplicidade, contagem em memória sobre os itens já carregados da página atual basta para corrigir a tela do print.)

### 5. Migração SQL — corrigir órfãos no banco

Criar migration `supabase/migrations/<timestamp>_fix_order_totals_and_items.sql` com:

```sql
-- 1) Preencher user_id em order_items órfãos (herda do pedido pai)
UPDATE public.order_items oi
SET user_id = o.user_id
FROM public.orders o
WHERE oi.order_id = o.id
  AND oi.user_id IS NULL
  AND o.user_id IS NOT NULL;

-- 2) Recalcular orders.total a partir da soma real dos itens
--    apenas onde houver divergência > 0.01 (evita ruído de ponto flutuante)
WITH sums AS (
  SELECT order_id, SUM(total) AS items_total
  FROM public.order_items
  GROUP BY order_id
)
UPDATE public.orders o
SET total = s.items_total
FROM sums s
WHERE o.id = s.order_id
  AND o.cancelled IS NOT TRUE
  AND ABS(COALESCE(o.total,0) - COALESCE(s.items_total,0)) > 0.01;
```

Isso conserta retroativamente os pedidos antigos que já gravaram total errado e os itens órfãos que sumiam por RLS.

## Resultado esperado

- Reimpressão exibe exatamente os itens e o total reais do pedido salvo (sem deduplicar — múltiplas latinhas com pesos diferentes somam normalmente).
- Pedidos novos sempre persistem `total = Σ itens.total`; relatórios financeiros e fluxo de caixa ficam consistentes.
- Histórico de pedidos passa a mostrar a quantidade real de itens (deixa de exibir "0" indevido) mesmo em contas com 1000+ pedidos.
- Pedidos legados são auto-corrigidos pela migração.
