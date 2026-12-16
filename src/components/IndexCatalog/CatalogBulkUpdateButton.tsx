"use client";

import { useState } from "react";
import {
  catalogApiRequest,
  catalogIdempotencyKey,
  requestCatalogPreview,
} from "@/components/IndexCatalog/catalogApiClient";
import type { IndexCatalogItem } from "@/types/indexCatalog";

interface BulkUpdateOutcome {
  item: IndexCatalogItem;
  error?: string;
}

/**
 * Valida de novo e republica, um de cada vez, os índices da seção "Publicados
 * sem os dados mais recentes".
 *
 * Antes o operador abria cada índice, clicava em "Validar assets e gerar
 * prévia" e depois em "Publicar". É o mesmo caminho, sem o formulário: a
 * validação lê a configuração já gravada no índice. Um índice que falha não
 * interrompe os outros; ele continua na seção, com o motivo abaixo do botão.
 */
export function CatalogBulkUpdateButton({
  items,
  buttonClass,
  onFinished,
}: {
  items: IndexCatalogItem[];
  buttonClass: string;
  /** Recarrega a listagem: quem foi atualizado sai da seção. */
  onFinished: () => Promise<unknown>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<BulkUpdateOutcome[] | null>(null);
  const running = progress !== null;
  const withDraftChanges = items.filter((item) => item.hasUnpublishedChanges);

  async function updateAll() {
    setConfirming(false);
    setOutcomes(null);
    const results: BulkUpdateOutcome[] = [];

    for (const [position, item] of items.entries()) {
      setProgress(
        `Atualizando ${position + 1} de ${items.length}: “${item.name}”…`,
      );
      try {
        await requestCatalogPreview(
          item.entryId,
          catalogIdempotencyKey("preview", item.entryId),
          Date.now(),
        );
        await catalogApiRequest(
          `/api/index-catalog/drafts/${encodeURIComponent(item.entryId)}/publish`,
          {
            method: "POST",
            headers: {
              "Idempotency-Key": catalogIdempotencyKey("publish", item.entryId),
            },
          },
        );
        results.push({ item });
      } catch (reason) {
        results.push({
          item,
          error:
            reason instanceof Error
              ? reason.message
              : "Falha ao validar ou publicar.",
        });
      }
    }

    setOutcomes(results);
    setProgress("Recarregando a lista…");
    await onFinished().catch(() => undefined);
    setProgress(null);
  }

  const failures = outcomes?.filter((outcome) => outcome.error) ?? [];
  const updated = (outcomes?.length ?? 0) - failures.length;

  return (
    <div className="mb-3 flex flex-col gap-2">
      {items.length > 0 && (
        <div>
          <button
            type="button"
            className={`${buttonClass} bg-[#646B2D] text-white`}
            disabled={running || confirming}
            onClick={() => setConfirming(true)}
          >
            {items.length === 1
              ? "Atualizar este índice"
              : `Atualizar todos (${items.length})`}
          </button>
        </div>
      )}
      {confirming && (
        <div
          role="group"
          aria-label="Confirmar a atualização"
          className="rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-stone-800"
        >
          <p>
            {items.length === 1
              ? "Este índice vai ser validado de novo com os dados atuais da pasta do Earth Engine e republicado:"
              : `Estes ${items.length} índices vão ser validados de novo com os dados atuais da pasta do Earth Engine e republicados, um de cada vez:`}
          </p>
          <ul className="my-2 list-disc pl-5">
            {items.map((item) => (
              <li key={item.entryId}>{item.name}</li>
            ))}
          </ul>
          {withDraftChanges.length > 0 && (
            <p className="mb-2 font-medium text-amber-900">
              {withDraftChanges.length === 1
                ? `“${withDraftChanges[0].name}” tem alterações em rascunho, que também vão ao ar.`
                : `${withDraftChanges.map((item) => `“${item.name}”`).join(", ")} têm alterações em rascunho, que também vão ao ar.`}
            </p>
          )}
          <p className="mb-3">
            Cada índice leva alguns minutos. Deixe esta página aberta até o fim;
            um índice que falhar não impede os outros.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              className={`${buttonClass} bg-[#646B2D] text-white`}
              onClick={() => void updateAll()}
            >
              Validar e republicar
            </button>
            <button
              type="button"
              className={`${buttonClass} border border-stone-300 bg-white`}
              onClick={() => setConfirming(false)}
            >
              Cancelar
            </button>
          </div>
        </div>
      )}
      {progress && (
        <p role="status" className="text-xs text-stone-600">
          {progress}
        </p>
      )}
      {outcomes && !running && (
        <div role="status" className="text-xs">
          {updated > 0 && (
            <p className="rounded-md bg-emerald-50 p-2 text-emerald-900">
              {updated === 1
                ? "1 índice atualizado e republicado."
                : `${updated} índices atualizados e republicados.`}
            </p>
          )}
          {failures.length > 0 && (
            <div className="mt-1 rounded-md bg-red-50 p-2 text-red-800">
              <p>
                {failures.length === 1
                  ? "1 índice não foi atualizado. Abra-o para corrigir:"
                  : `${failures.length} índices não foram atualizados. Abra cada um para corrigir:`}
              </p>
              <ul className="mt-1 list-disc pl-5">
                {failures.map(({ item, error }) => (
                  <li key={item.entryId}>
                    <strong>{item.name}:</strong> {error}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
