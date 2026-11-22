import { config } from "./config";
import { salesAll, salesItemsAll, salesStatusHistoriesAll } from "./saipos/dataApi";
import { upsertOrdersRaw, upsertSaleStatusHistory, upsertSaleType } from "./db";
import { fmtUtc, sleep, trimOrEmpty } from "./utils/common";
import { clearHeartbeat, heartbeat } from "./heartbeatDb";
import { shortError } from "./heartbeat";


/**
 * Janela: pega últimos N dias, mas termina em "agora - 26h" por causa do delay da Data API.
 * (mantém simples e robusto para começar)
 */
function computeWindowUtc(daysBack: number): { start: Date; end: Date } {
  const now = new Date();

  // Saipos Data API tem delay ~16h; usamos 17h para margem
  const end = new Date(now.getTime() - 17 * 60 * 60 * 1000);

  // volta N dias a partir do end
  const start = new Date(end.getTime() - daysBack * 24 * 60 * 60 * 1000);

  return { start, end };
}

const SALE_TYPE_FALLBACK_NAME: Record<number, string> = {
  1: "Entrega",
  2: "Retirada no balcão / Takeout",
  3: "Salão (mesas e comandas)",
  4: "Ficha / Senha",
};

export async function runWorkerForever(): Promise<void> {
  console.log("🚀 Worker (Data API ingest) iniciado.");

  if (config.workerMode !== "ingest") await clearHeartbeat("sales");

  while (true) {
    try {
      if (config.workerMode !== "ingest") {
        // modo seguro: não faz nada
        await sleep(config.pollIntervalMs);
        continue;
      }

      const { start, end } = computeWindowUtc(config.ingest.daysBack);

      const p_date_column_filter = "shift_date";
      const p_filter_date_start = fmtUtc(start);
      const p_filter_date_end = fmtUtc(end);

      // 1) vendas
      const sales = await salesAll({
        p_date_column_filter,
        p_filter_date_start,
        p_filter_date_end,
        p_limit: 300,
        maxPages: 200,
      });

      // 2) itens das vendas (endpoint separado)
      const items = await salesItemsAll({
        p_date_column_filter,
        p_filter_date_start,
        p_filter_date_end,
        p_limit: 300,
        maxPages: 400,
      });

      // 3) histórico de status (estrutura: venda + array histories)
      const statusSales = await salesStatusHistoriesAll({
        p_date_column_filter: "created_at",
        p_filter_date_start,
        p_filter_date_end,
        p_limit: 300,
        maxPages: 200,
      });

      const receivedAtIso = new Date().toISOString();
      let statusUpserted = 0;
      let statusSkipped = 0;

      for (const sale of statusSales) {
        const idStore = trimOrEmpty((sale as any)?.id_store);
        const idSale = trimOrEmpty((sale as any)?.id_sale);
        const histories = Array.isArray((sale as any)?.histories)
          ? (sale as any).histories
          : Array.isArray((sale as any)?.sale_status_histories)
            ? (sale as any).sale_status_histories
            : [];

        if (!idStore || !idSale || histories.length === 0) continue;

        for (const h of histories) {
          const idSaleStatusHistory = trimOrEmpty(
            (h as any)?.id_sale_status_history ?? (h as any)?.id
          );
          const statusName = trimOrEmpty(
            (h as any)?.desc_store_sale_status ??
            (h as any)?.desc_sale_status ??
            (h as any)?.status_name ??
            (h as any)?.status
          );
          const statusCreatedAtSource = trimOrEmpty((h as any)?.created_at);

          if (!idSaleStatusHistory || !statusName || !statusCreatedAtSource) {
            statusSkipped++;
            continue;
          }

          await upsertSaleStatusHistory({
            provider: "saipos",
            id_sale_status_history: idSaleStatusHistory,
            store_id: idStore,
            order_id: idSale,
            status_name: statusName,
            status_created_at_source: statusCreatedAtSource,
            received_at: receivedAtIso,
            raw_payload: h,
          });
          statusUpserted++;
        }
      }

      // 4) indexa itens por (id_store,id_sale)
      // /v1/sales_items pode retornar:
      // - linhas de item (formato antigo), ou
      // - vendas com array `items` dentro (formato atual observado).
      const itemsBySale = new Map<string, any[]>();
      for (const it of items) {
        const idStore = String((it as any)?.id_store ?? "");
        const idSale = String((it as any)?.id_sale ?? "");
        if (!idStore || !idSale) continue;

        const key = `${idStore}:${idSale}`;

        // Caso o registro já venha agrupado por venda
        if (Array.isArray((it as any)?.items)) {
          itemsBySale.set(key, (it as any).items);
          continue;
        }

        // Fallback: registro já é um item individual
        const arr = itemsBySale.get(key);
        if (arr) arr.push(it);
        else itemsBySale.set(key, [it]);
      }

      console.log(
        `📦 Window shift_date UTC: ${p_filter_date_start} -> ${p_filter_date_end} | sales=${sales.length} | items=${items.length} | status_sales=${statusSales.length} | status_upserted=${statusUpserted} | status_skipped=${statusSkipped}`
      );

      // 5) seed/upsert de tipos de venda (id + nome)
      const saleTypesById = new Map<number, string>();
      for (const sale of sales) {
        const idRaw = (sale as any)?.id_sale_type;
        if (idRaw == null || idRaw === "") continue;

        const saleTypeId = Number(idRaw);
        if (!Number.isFinite(saleTypeId)) continue;

        const fromPayload = trimOrEmpty(
          (sale as any)?.desc_sale_type ??
          (sale as any)?.desc_store_sale_type ??
          (sale as any)?.sale_type_name
        );
        const name = fromPayload || SALE_TYPE_FALLBACK_NAME[saleTypeId];
        if (!name) continue;
        saleTypesById.set(saleTypeId, name);
      }

      for (const [saleTypeId, name] of saleTypesById.entries()) {
        await upsertSaleType({
          provider: "saipos",
          sale_type_id: saleTypeId,
          name,
        });
      }

      // 6) salva em orders_raw com payload enriquecido
      let upserted = 0;

      for (const sale of sales) {
        const idStore = String((sale as any)?.id_store ?? "");
        const idSale = String((sale as any)?.id_sale ?? "");
        if (!idStore || !idSale) continue;

        const key = `${idStore}:${idSale}`;
        const saleItems = itemsBySale.get(key) ?? [];

        const payloadEnriched = {
          ...sale,
          items: saleItems,
        };

        await upsertOrdersRaw({
          provider: "saipos",
          store_id: idStore,
          order_id: idSale,
          canceled: String((sale as any)?.canceled ?? "").toUpperCase() === "Y",
          received_at: receivedAtIso,
          payload: payloadEnriched,
        });

        upserted++;
      }

      console.log(`✅ orders_raw upserted=${upserted}`);

      await heartbeat("sales", { ok: true });

      await sleep(config.pollIntervalMs);
    } catch (e: any) {
      console.error("❌ Worker error:", e?.message || e);
      await heartbeat("sales", { ok: false, error: shortError(e) });
      await sleep(3000);
    }
  }
}
