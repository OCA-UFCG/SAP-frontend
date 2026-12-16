import { describe, expect, it } from "vitest";
import {
  parseForecastFacetsInput,
  tryParsePanelLayerForecastFacets,
} from "@/contracts/panelLayerForecast";
import {
  getForecastEmissionDate,
  getForecastFilterOptions,
  getForecastMembers,
  resolveDefaultForecastSelection,
  resolveForecastSelection,
  type ForecastMember,
} from "@/utils/forecastGroup";
import type { PanelLayerI } from "@/utils/interfaces";

function forecastLayer(
  id: string,
  source: string,
  variable: string,
  kind: string,
  quarterly = false,
): PanelLayerI {
  return {
    sys: { id },
    id,
    name: id,
    description: "",
    imageData: {} as PanelLayerI["imageData"],
    forecastFacets: { source, variable, kind },
    statisticsSource: (quarterly
      ? { kind: "gee-feature-collection", properties: { season: "temporada" } }
      : {
          kind: "gee-feature-collection",
          properties: {},
        }) as unknown as PanelLayerI["statisticsSource"],
  };
}

// As 10 previsões publicadas em outubro de 2026.
const LAYERS: PanelLayerI[] = [
  forecastLayer("inmet-t-mensal", "INMET", "Temperatura", "Anomalia"),
  forecastLayer("inmet-t-tri", "INMET", "Temperatura", "Anomalia", true),
  forecastLayer("inmet-p-mensal", "INMET", "Precipitação", "Anomalia"),
  forecastLayer("inmet-p-tri", "INMET", "Precipitação", "Anomalia", true),
  forecastLayer("inmet-p-acumulado", "INMET", "Precipitação", "Acumulado"),
  forecastLayer("inmet-p-prob", "INMET", "Precipitação", "Probabilidade"),
  forecastLayer("cptec-t-mensal", "CPTEC", "Temperatura", "Anomalia"),
  forecastLayer("cptec-t-tri", "CPTEC", "Temperatura", "Anomalia", true),
  forecastLayer("cptec-p-mensal", "CPTEC", "Precipitação", "Anomalia"),
  forecastLayer("cptec-p-tri", "CPTEC", "Precipitação", "Anomalia", true),
];

const members = getForecastMembers(LAYERS);

function member(id: string): ForecastMember {
  const found = members.find((candidate) => candidate.layer.id === id);
  if (!found) throw new Error(`sem ${id}`);
  return found;
}

describe("getForecastMembers", () => {
  it("lê a periodicidade da coluna de temporada e ignora quem não declarou filtros", () => {
    const loose = { ...LAYERS[0], id: "monitor", forecastFacets: null };

    const result = getForecastMembers([loose, LAYERS[0], LAYERS[1]]);

    expect(
      result.map(({ layer, periodicity }) => [layer.id, periodicity]),
    ).toEqual([
      ["inmet-t-mensal", "monthly"],
      ["inmet-t-tri", "quarterly"],
    ]);
  });
});

describe("resolveForecastSelection", () => {
  it("sem escolha, liga a primeira opção de cada filtro", () => {
    // CPTEC não tem Acumulado, então o primeiro tipo que existe é Anomalia.
    expect(resolveForecastSelection(members, {})?.layer.id).toBe(
      "cptec-p-mensal",
    );
  });

  it("trocar a periodicidade mantém fonte, variável e tipo", () => {
    const next = resolveForecastSelection(members, {
      ...member("inmet-t-mensal"),
      periodicity: "quarterly",
    });

    expect(next?.layer.id).toBe("inmet-t-tri");
  });

  it("quando o tipo some na fonte nova, cai na primeira opção que existe", () => {
    const next = resolveForecastSelection(members, {
      ...member("inmet-p-acumulado"),
      source: "CPTEC",
    });

    expect(next?.layer.id).toBe("cptec-p-mensal");
  });

  it("compara sem acento e sem caixa", () => {
    const next = resolveForecastSelection(members, {
      source: "inmet",
      variable: "precipitacao",
      periodicity: "monthly",
      kind: "probabilidade",
    });

    expect(next?.layer.id).toBe("inmet-p-prob");
  });

  it("sem previsões, não escolhe nada", () => {
    expect(resolveForecastSelection([], {})).toBeNull();
  });
});

describe("resolveDefaultForecastSelection", () => {
  it("abre no Valor previsto mesmo quando a primeira fonte não o tem", () => {
    // CPTEC vem antes de INMET, mas só o INMET tem Acumulado.
    expect(resolveDefaultForecastSelection(members)?.layer.id).toBe(
      "inmet-p-acumulado",
    );
  });

  it("com Valor previsto nas duas fontes, fica na primeira", () => {
    const withCptec = getForecastMembers([
      ...LAYERS,
      forecastLayer("cptec-p-acumulado", "CPTEC", "Precipitação", "Acumulado"),
    ]);

    expect(resolveDefaultForecastSelection(withCptec)?.layer.id).toBe(
      "cptec-p-acumulado",
    );
  });

  it("sem Valor previsto publicado, cai na primeira opção de cada filtro", () => {
    const withoutAccumulated = members.filter(
      (candidate) => candidate.kind !== "Acumulado",
    );

    expect(
      resolveDefaultForecastSelection(withoutAccumulated)?.layer.id,
    ).toBe("cptec-p-mensal");
  });
});

describe("getForecastFilterOptions", () => {
  it("apaga os tipos que não existem para o que está escolhido acima", () => {
    const options = getForecastFilterOptions(
      members,
      member("inmet-t-mensal"),
    );

    expect(options.source.map(({ value, enabled }) => [value, enabled])).toEqual(
      [
        ["CPTEC", true],
        ["INMET", true],
      ],
    );
    expect(options.kind).toEqual([
      { value: "Acumulado", enabled: false, selected: false },
      { value: "Anomalia", enabled: true, selected: true },
      { value: "Probabilidade", enabled: false, selected: false },
    ]);
  });

  it("libera Acumulado e Probabilidade só em INMET · Precipitação · Mensal", () => {
    const enabledKinds = (id: string) =>
      getForecastFilterOptions(members, member(id))
        .kind.filter((option) => option.enabled)
        .map((option) => option.value);

    expect(enabledKinds("inmet-p-mensal")).toEqual([
      "Acumulado",
      "Anomalia",
      "Probabilidade",
    ]);
    expect(enabledKinds("inmet-p-tri")).toEqual(["Anomalia"]);
    expect(enabledKinds("cptec-p-mensal")).toEqual(["Anomalia"]);
  });

  it("mostra mensal antes de trimestral", () => {
    const options = getForecastFilterOptions(members, member("cptec-t-tri"));

    expect(options.periodicity).toEqual([
      { value: "monthly", enabled: true, selected: false },
      { value: "quarterly", enabled: true, selected: true },
    ]);
  });
});

describe("parseForecastFacetsInput", () => {
  it("três campos vazios significam que o índice não entra nos filtros", () => {
    expect(
      parseForecastFacetsInput({ source: " ", variable: "", kind: "" }),
    ).toBeUndefined();
    expect(parseForecastFacetsInput(undefined)).toBeUndefined();
  });

  it("recusa preenchimento parcial dizendo o que falta", () => {
    expect(() =>
      parseForecastFacetsInput({ source: "INMET", variable: "", kind: "" }),
    ).toThrow("Preencha também Variável e Tipo da previsão climática.");
  });

  it("apara os espaços", () => {
    expect(
      parseForecastFacetsInput({
        source: " INMET ",
        variable: "Precipitação",
        kind: "Anomalia ",
      }),
    ).toEqual({ source: "INMET", variable: "Precipitação", kind: "Anomalia" });
  });

  it("na leitura do publicado, um valor inválido vira null em vez de erro", () => {
    expect(tryParsePanelLayerForecastFacets({ source: "INMET" })).toBeNull();
    expect(tryParsePanelLayerForecastFacets("INMET")).toBeNull();
  });
});

describe("getForecastEmissionDate", () => {
  function withEmission(latestValue: unknown): Pick<PanelLayerI, "imageData"> {
    return {
      imageData: {
        mapVisualization: {
          imageCollectionSelection: {
            latestProperty: "data_emissao",
            latestValue,
            filterProperty: "lead_time",
          },
        },
      } as unknown as PanelLayerI["imageData"],
    };
  }

  it("lê a emissão que o catálogo fixou, no formato do asset", () => {
    expect(getForecastEmissionDate(withEmission(20260901))).toBe("2026-09-01");
    expect(getForecastEmissionDate(withEmission("20261001"))).toBe(
      "2026-10-01",
    );
    expect(getForecastEmissionDate(withEmission("2026-10-01"))).toBe(
      "2026-10-01",
    );
  });

  it("não inventa data quando a camada não fixou emissão ou o valor não é uma data", () => {
    expect(getForecastEmissionDate(LAYERS[0])).toBeNull();
    expect(getForecastEmissionDate(withEmission(undefined))).toBeNull();
    expect(getForecastEmissionDate(withEmission(20261301))).toBeNull();
    expect(getForecastEmissionDate(withEmission(20260231))).toBeNull();
    expect(getForecastEmissionDate(withEmission(1790000000000))).toBeNull();
    expect(getForecastEmissionDate(null)).toBeNull();
  });
});
