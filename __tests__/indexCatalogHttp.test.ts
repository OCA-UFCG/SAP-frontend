import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/catalog-access", () => ({
  hasTrustedMutationOrigin: vi.fn(),
  resolveCatalogRequestAccess: vi.fn(),
}));
vi.mock("@/services/indexCatalog/indexCatalogService", () => ({
  getCatalogValidationFromError: () => undefined,
}));

import { catalogErrorResponse } from "@/app/api/index-catalog/http";

describe("index catalog HTTP errors", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 400 for a missing class or measure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = catalogErrorResponse(
      new Error("Cadastre pelo menos uma classe ou medida."),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Cadastre pelo menos uma classe ou medida.",
    });
  });

  // Dois cliques em "Salvar" com o servidor lento: o primeiro grava, o
  // segundo chega com a versão antiga e o Contentful recusa.
  it("explica o conflito de versão do Contentful em vez de mostrar o JSON", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = catalogErrorResponse(
      Object.assign(
        new Error(
          'Atualização da entry x falhou com status 409: {"sys":{"id":"VersionMismatch"}}',
        ),
        { status: 409 },
      ),
    );

    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/Recarregue a página/u);
    expect(body.error).not.toMatch(/VersionMismatch/u);
  });
});
