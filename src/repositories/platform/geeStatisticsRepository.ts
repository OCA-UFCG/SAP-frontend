import "server-only";
import { isDeepStrictEqual } from "node:util";

import ee from "@google/earthengine";
import { getGeeStatisticsSource } from "@/config/geeStatistics";
import {
  getGeeStatisticsRequestedProperties,
  inferGeeStatisticsSchema,
  resolveGeeStatisticsSource,
} from "@/contracts/geeStatistics";
import type {
  GeeFeatureCollectionStatisticsSource,
  GeeStatisticsSchema,
  GeeStatisticsSource,
  PublishedGeeStatisticsSource,
  ResolvedGeeStatisticsSource,
} from "@/contracts/geeStatistics";
import {
  isGeeMunicipalValueTableSource,
  type GeeMunicipalValueTableStatisticsSource,
} from "@/contracts/geeMunicipalValueTable";
import { isMunicipalSpreadsheetSource } from "@/contracts/municipalSpreadsheet";
import {
  getMunicipalValueTableMunicipalitiesYearValues,
  getMunicipalValueTableYearPatch,
} from "@/repositories/platform/geeMunicipalValueTableRepository";
import { buildSpatialLocationKey } from "@/contracts/spatialLocationKey.mjs";
import {
  evaluateGeeExpression,
  evaluateGeeObject,
  initializeGee,
} from "@/infrastructure/earth-engine/client";
import {
  buildStatisticsRowsCacheKey,
  getOrLoadStatisticsRows,
  MUNICIPALITIES_BY_PERIOD_LIMIT,
} from "@/repositories/platform/geeStatisticsRowsCache";
import { readMunicipalStatisticsSnapshot } from "@/repositories/platform/municipalStatisticsSnapshot";
import {
  readMunicipalTableRows,
  type MunicipalTableLayout,
} from "@/repositories/platform/municipalTableSnapshot";
import {
  buildMergedRowsExpression,
  inlineCloudApiExpression,
  isAssetRowsRead,
  type AssetRowsRead,
  type CloudApiExpression,
  type CloudApiNode,
} from "@/repositories/platform/geeStatisticsRowsExpression";
import {
  readStatisticsSeries,
  setMergedCollectionsEvaluator,
  STATISTICS_OWNER_PROPERTY,
} from "@/repositories/platform/geeStatisticsSeriesBatcher";
import { resolveGeeStateCode, STATE_KEY_PATTERN } from "@/utils/geeStateCode";
import {
  MUNICIPALITY_KEY_PATTERN,
  shouldIncludeLocation,
} from "@/utils/statisticsLocationScope";
import type { CompactTerritorialAnalysisDatasetPatch } from "@/utils/municipalAnalysisMerge";
import { statesObj } from "@/utils/constants";

const AGGREGATE_LOCATION_PATTERN = /^(2_regiao|3_bioma|4_asd|5_semiarido)-/u;

const SOURCE_LEVEL_BY_LOCATION_PREFIX: Record<string, string> = {
  "2_regiao": "2_Regiao",
  "3_bioma": "3_Bioma",
  "4_asd": "4_ASD",
  "5_semiarido": "5_Semiarido",
};
const PERCENTAGE_SUM_TOLERANCE = 0.2;
// Quantos assets da série podem ser tentados como amostra do schema antes de a
// leitura desistir. O teto existe porque a tentativa é sequencial: numa queda
// geral do Earth Engine, percorrer os 45 anos do índice de aridez somaria 45
// idas fracassadas antes de responder ao usuário.
const SCHEMA_ASSET_CANDIDATES = 3;

interface EvaluatedFeature {
  properties?: Record<string, unknown>;
}

interface EvaluatedFeatureCollection {
  features?: EvaluatedFeature[];
}

/**
 * As colunas de cada série, guardadas no `globalThis` e não numa variável do
 * módulo.
 *
 * O Next empacota o código da subida do servidor (`instrumentation`) separado
 * das rotas, e cada pacote recebe a sua própria cópia deste módulo. Numa
 * variável do módulo, as colunas aquecidas na subida ficavam numa cópia que a
 * rota do relatório nunca lia: o primeiro relatório depois do deploy lia as 17
 * de novo e levava 5,1 s, contra 2,5 s do segundo.
 */
const sharedState = globalThis as typeof globalThis & {
  __geeStatisticsPropertyNames?: Map<string, Promise<string[]>>;
};
const propertyNamesBySourceRevision =
  (sharedState.__geeStatisticsPropertyNames ??= new Map<
    string,
    Promise<string[]>
  >());

export interface GeeStatisticsMetrics {
  areaTotalHa?: number;
  classAreaHa?: number[];
  mean?: number;
  median?: number;
  mode?: number;
  min?: number;
  max?: number;
}

export interface GeeStatisticsYearResult {
  assetId: string;
  featureCount: number;
  omittedZeroValueLocationKeys: string[];
  patch: CompactTerritorialAnalysisDatasetPatch;
  metrics: Record<string, GeeStatisticsMetrics>;
}

function normalizeText(value: unknown): string {
  return String(value ?? "").trim();
}

function getStateCode(
  source: ResolvedGeeStatisticsSource,
  row: Record<string, unknown>,
): string | null {
  return resolveGeeStateCode(
    row[source.properties.stateCode],
    row[source.properties.locationName],
  );
}

function getLocation(
  source: ResolvedGeeStatisticsSource,
  row: Record<string, unknown>,
): { key: string; label: string } {
  const level = normalizeText(row[source.properties.level]);
  const locationName = normalizeText(row[source.properties.locationName]);

  if (level === "1_BR") {
    return { key: "br", label: "Brasil" };
  }

  if (level === "6_Estado") {
    const stateCode = getStateCode(source, row);

    if (!stateCode) {
      throw new Error(
        `Linha estadual do GEE sem UF reconhecida: ${locationName}`,
      );
    }

    return {
      key: stateCode,
      label: statesObj[stateCode as keyof typeof statesObj] ?? locationName,
    };
  }

  if (level === "7_Municipio") {
    const municipalityCode = normalizeText(
      row[source.properties.municipalityCode],
    );

    if (!MUNICIPALITY_KEY_PATTERN.test(municipalityCode)) {
      throw new Error(
        `Linha municipal do GEE sem CD_MUN válido: ${municipalityCode || locationName}`,
      );
    }

    const stateCode = getStateCode(source, row)?.toUpperCase();
    return {
      key: municipalityCode,
      label: stateCode ? `${locationName} - ${stateCode}` : locationName,
    };
  }

  return {
    key: buildSpatialLocationKey(level, locationName),
    label: locationName,
  };
}

function toFiniteNumber(value: unknown, context: string): number {
  const parsed = typeof value === "number" ? value : Number(value);

  if (!Number.isFinite(parsed)) {
    throw new Error(`Valor estatístico inválido em ${context}.`);
  }

  return parsed;
}

function toOptionalFiniteNumber(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") {
    return undefined;
  }

  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function getMetrics(
  source: ResolvedGeeStatisticsSource,
  schema: GeeStatisticsSchema,
  row: Record<string, unknown>,
): GeeStatisticsMetrics {
  const classAreaHa = schema.classAreaProperties.map((property) =>
    toOptionalFiniteNumber(row[property]),
  );
  const scalarMetrics = source.properties.scalarMetrics;

  if (
    classAreaHa.some((value) => value !== undefined) &&
    classAreaHa.some((value) => value === undefined)
  ) {
    throw new Error(
      `Linha do asset estatístico ${source.assetId} possui áreas de classe incompletas.`,
    );
  }

  return {
    areaTotalHa: toOptionalFiniteNumber(row[source.properties.totalArea]),
    ...(classAreaHa.some((value) => value !== undefined)
      ? { classAreaHa: classAreaHa as number[] }
      : {}),
    ...(scalarMetrics?.mean
      ? { mean: toOptionalFiniteNumber(row[scalarMetrics.mean]) }
      : {}),
    ...(scalarMetrics?.median
      ? { median: toOptionalFiniteNumber(row[scalarMetrics.median]) }
      : {}),
    ...(scalarMetrics?.mode
      ? { mode: toOptionalFiniteNumber(row[scalarMetrics.mode]) }
      : {}),
    ...(scalarMetrics?.min
      ? { min: toOptionalFiniteNumber(row[scalarMetrics.min]) }
      : {}),
    ...(scalarMetrics?.max
      ? { max: toOptionalFiniteNumber(row[scalarMetrics.max]) }
      : {}),
  };
}

function validatePercentageDistribution(
  source: ResolvedGeeStatisticsSource,
  locationKey: string,
  yearKey: string,
  values: number[],
): boolean {
  if (values.some((value) => value < 0 || value > 100)) {
    throw new Error(
      `Asset estatístico ${source.assetId} possui percentual fora do intervalo 0–100 em ${locationKey}/${yearKey}.`,
    );
  }

  const isAllZero = values.every((value) => value === 0);
  const sum = values.reduce((total, value) => total + value, 0);

  if (!isAllZero && Math.abs(sum - 100) > PERCENTAGE_SUM_TOLERANCE) {
    throw new Error(
      `Asset estatístico ${source.assetId} possui percentuais que somam ${sum} em ${locationKey}/${yearKey}; esperado 100 ± ${PERCENTAGE_SUM_TOLERANCE}.`,
    );
  }

  return !isAllZero;
}

export function mapGeeStatisticsRows(
  source: ResolvedGeeStatisticsSource,
  schema: GeeStatisticsSchema,
  yearKey: string,
  requestedLocationKey: string,
  rows: Record<string, unknown>[],
  classCount: number,
): GeeStatisticsYearResult {
  if (schema.percentageProperties.length !== classCount) {
    throw new Error(
      `Asset estatístico ${source.assetId} possui ${schema.percentageProperties.length} classes, mas a camada possui ${classCount}.`,
    );
  }

  const locations: Record<string, string> = {};
  const values: Record<string, number[]> = {};
  const metrics: Record<string, GeeStatisticsMetrics> = {};
  const omittedZeroValueLocationKeys: string[] = [];
  const seenLocationKeys = new Set<string>();

  for (const row of rows) {
    const location = getLocation(source, row);

    if (!shouldIncludeLocation(requestedLocationKey, location.key)) {
      continue;
    }

    if (seenLocationKeys.has(location.key)) {
      throw new Error(
        `Asset estatístico ${source.assetId} possui localidade duplicada: ${location.key}/${yearKey}.`,
      );
    }
    seenLocationKeys.add(location.key);
    locations[location.key] = location.label;
    metrics[location.key] = getMetrics(source, schema, row);

    const locationValues = schema.percentageProperties.map((property) =>
      toFiniteNumber(row[property], `${location.key}/${yearKey}/${property}`),
    );

    if (
      !validatePercentageDistribution(
        source,
        location.key,
        yearKey,
        locationValues,
      )
    ) {
      omittedZeroValueLocationKeys.push(location.key);
      continue;
    }

    values[location.key] = locationValues;
  }

  return {
    assetId: source.assetId,
    featureCount: rows.length,
    omittedZeroValueLocationKeys,
    patch: {
      locations,
      years: {
        [yearKey]: {
          valuesScale: 1,
          values,
        },
      },
    },
    metrics,
  };
}

/**
 * A identidade da série inteira, e não a de um período. Uma fonte
 * `period-template` resolve um `assetId` diferente por período, então usar o
 * asset resolvido como chave de cache criava uma entrada por ano.
 */
function getStatisticsSeriesKey(
  source: GeeFeatureCollectionStatisticsSource,
): string {
  return source.asset.type === "fixed"
    ? source.asset.assetId
    : source.asset.assetIdTemplate;
}

/**
 * Os assets de cada série por lista de períodos, já calculados. O relatório
 * pede um período de cada vez, e cada pedido calculava a série inteira de novo:
 * no CDI são 927 decêndios x 927 nomes de tabela, ~400 ms de CPU por relatório
 * — escondidos atrás da espera pelo Earth Engine até a série vir do disco.
 */
const seriesAssetIdsByPeriods = new Map<string, string[]>();
const SERIES_ASSET_IDS_CACHE_MAX_ENTRIES = 200;

/**
 * Os assets distintos que cobrem os períodos publicados, em ordem estável.
 *
 * Costuma ser bem menor que a lista de períodos: o template do Monitor de Secas
 * da ANA é anual e a granularidade é mensal, então os 30 períodos moram em 3
 * assets. Numa fonte `fixed` a lista tem sempre um item só.
 *
 * @example
 * resolveSeriesAssetIds(source, ["2020", "2021"], "projects/x/t_2020");
 * // ["projects/x/t_2020", "projects/x/t_2021"]
 */
function resolveSeriesAssetIds(
  source: GeeFeatureCollectionStatisticsSource,
  periodKeys: readonly string[],
  requestedAssetId: string,
): string[] {
  const cacheKey = `${source.periodGranularity}\n${getStatisticsSeriesKey(source)}\n${periodKeys.join(",")}`;
  let periodAssetIds = seriesAssetIdsByPeriods.get(cacheKey);

  if (!periodAssetIds) {
    const assetIds = new Set<string>();
    for (const periodKey of periodKeys) {
      try {
        assetIds.add(resolveGeeStatisticsSource(source, periodKey).assetId);
      } catch {
        // Um período publicado incompatível com a granularidade da fonte é um
        // problema daquele período: ele falha sozinho quando o painel o pede, e
        // não pode derrubar a leitura de todos os outros.
      }
    }

    periodAssetIds = [...assetIds];
    if (seriesAssetIdsByPeriods.size >= SERIES_ASSET_IDS_CACHE_MAX_ENTRIES) {
      seriesAssetIdsByPeriods.delete(
        seriesAssetIdsByPeriods.keys().next().value!,
      );
    }
    seriesAssetIdsByPeriods.set(cacheKey, periodAssetIds);
  }

  return [...new Set([requestedAssetId, ...periodAssetIds])].sort();
}

function getAggregateLevel(locationKey: string): string | null {
  const prefix = locationKey.match(AGGREGATE_LOCATION_PATTERN)?.[1];
  return prefix ? (SOURCE_LEVEL_BY_LOCATION_PREFIX[prefix] ?? null) : null;
}

function buildLocationFilter(
  source: ResolvedGeeStatisticsSource,
  locationKey: string,
) {
  if (locationKey === "br") {
    return ee.Filter.or(
      ee.Filter.eq(source.properties.level, "1_BR"),
      ee.Filter.eq(source.properties.level, "6_Estado"),
    );
  }

  if (MUNICIPALITY_KEY_PATTERN.test(locationKey)) {
    return ee.Filter.and(
      ee.Filter.eq(source.properties.level, "7_Municipio"),
      ee.Filter.eq(source.properties.municipalityCode, locationKey),
    );
  }

  if (STATE_KEY_PATTERN.test(locationKey) && locationKey in statesObj) {
    // Some tables store the state name instead of its acronym in NM_UF. The
    // state slice has only 27 rows, so selecting the requested state after the
    // evaluation keeps the query small without coupling it to that convention.
    return ee.Filter.eq(source.properties.level, "6_Estado");
  }

  const aggregateLevel = getAggregateLevel(locationKey);
  if (aggregateLevel) {
    return ee.Filter.eq(source.properties.level, aggregateLevel);
  }

  throw new Error(`Chave territorial GEE inválida: ${locationKey}.`);
}

/**
 * A ordem em que os assets da série são tentados como amostra do schema: o do
 * período pedido primeiro, depois os mais recentes.
 *
 * `assetIds` chega ordenado por nome, e o nome de um `period-template` termina
 * no período — por isso o mais recente é o último.
 */
function getSchemaAssetCandidates(
  source: ResolvedGeeStatisticsSource,
  seriesAssetIds: readonly string[],
): string[] {
  const candidates = new Set<string>([source.assetId]);

  for (const assetId of [...seriesAssetIds].reverse()) {
    if (candidates.size >= SCHEMA_ASSET_CANDIDATES) break;
    candidates.add(assetId);
  }

  return [...candidates];
}

/**
 * As colunas da série, lidas do primeiro asset que responder.
 *
 * Todos os assets de um índice têm as mesmas colunas — o catálogo valida isso
 * ao publicar —, então qualquer um serve de amostra. Insistir no asset do
 * período pedido fazia um asset ilegível sozinho (uma reingestão em andamento,
 * por exemplo) derrubar a camada inteira, inclusive os anos que estavam no ar.
 */
async function loadSeriesPropertyNames(
  assetIds: readonly string[],
): Promise<string[]> {
  let firstError: unknown;

  for (const assetId of assetIds) {
    try {
      const collection = ee.FeatureCollection(assetId);
      const propertyNames = await evaluateGeeObject<string[]>(
        ee.Feature(collection.first()).propertyNames(),
      );

      if (Array.isArray(propertyNames)) return propertyNames;

      firstError ??= new Error(
        `Não foi possível identificar o schema do asset estatístico ${assetId}.`,
      );
    } catch (error) {
      firstError ??= error;
    }
  }

  throw (
    firstError ??
    new Error(
      `Nenhum asset estatístico informado para identificar o schema da série.`,
    )
  );
}

async function getGeeStatisticsSchema(
  source: ResolvedGeeStatisticsSource,
  sourceRevision?: string,
  seriesAssetIds: readonly string[] = [],
): Promise<GeeStatisticsSchema> {
  // A chave é a série, não o asset do período. O catálogo valida que todas as
  // tabelas de um índice têm o mesmo conjunto de colunas, então ler o schema de
  // uma responde por todas; antes eram 45 `propertyNames()` ao abrir o índice
  // de aridez do ERA5-Land, um por ano, além das 45 leituras de linhas.
  const cacheKey = `${sourceRevision ?? "legacy"}::${getStatisticsSeriesKey(source)}`;
  let propertyNamesPromise = propertyNamesBySourceRevision.get(cacheKey);
  if (!propertyNamesPromise) {
    propertyNamesPromise = loadSeriesPropertyNames(
      getSchemaAssetCandidates(source, seriesAssetIds),
    );
    propertyNamesBySourceRevision.set(cacheKey, propertyNamesPromise);
  }

  try {
    return inferGeeStatisticsSchema(source, await propertyNamesPromise);
  } catch (error) {
    propertyNamesBySourceRevision.delete(cacheKey);
    throw error;
  }
}

/**
 * A sub-coleção de um asset: filtrada pelo território, reduzida às colunas
 * pedidas e marcada com o número do pedido.
 *
 * A marcação existe porque a leitura viaja junto com a de outras camadas: sem
 * ela, a resposta conjunta não diria de qual série cada linha veio.
 */
function buildAssetRowsCollection(
  assetId: string,
  properties: string[],
  locationFilter: unknown,
  ownerTag: number,
) {
  return ee
    .FeatureCollection(assetId)
    .filter(locationFilter)
    .map((feature: unknown) =>
      ee.Feature(
        null,
        ee
          .Feature(feature)
          .toDictionary(properties)
          .set(STATISTICS_OWNER_PROPERTY, ownerTag),
      ),
    );
}

let rowsTemplateVerdict: boolean | null = null;

/**
 * Se o molde de `geeStatisticsRowsExpression` descreve a mesma computação que
 * o SDK serializaria. Verificado uma vez por processo, com o filtro da primeira
 * leitura, antes de qualquer pedido usar o molde.
 *
 * O molde copia o formato que o SDK produz hoje. Se uma versão nova do SDK
 * mudar esse formato, a leitura volta ao serializador do SDK e o log avisa,
 * em vez de mandar ao Earth Engine uma expressão que ele leia de outro jeito.
 */
function rowsTemplateMatchesSdk(
  locationFilter: unknown,
  filterNode: CloudApiNode,
): boolean {
  if (rowsTemplateVerdict !== null) return rowsTemplateVerdict;

  const sample = [
    { assetId: "projects/sedes/molde/a", ownerTag: 1 },
    { assetId: "projects/sedes/molde/b", ownerTag: 2 },
  ];
  const properties = ["ano", "valor"];
  try {
    const fromSdk = ee.Serializer.encodeCloudApi(
      ee
        .FeatureCollection(
          sample.map(({ assetId, ownerTag }) =>
            buildAssetRowsCollection(
              assetId,
              properties,
              locationFilter,
              ownerTag,
            ),
          ),
        )
        .flatten(),
    ) as CloudApiExpression;
    const fromTemplate = buildMergedRowsExpression(
      sample.map((read) => ({ ...read, properties, filter: filterNode })),
    );
    rowsTemplateVerdict = isDeepStrictEqual(
      inlineCloudApiExpression(fromSdk),
      inlineCloudApiExpression(fromTemplate),
    );
  } catch (error) {
    console.error("[geeStatistics] falha ao conferir o molde da leitura:", error);
    rowsTemplateVerdict = false;
  }

  if (!rowsTemplateVerdict) {
    console.error(
      "[geeStatistics] o molde da leitura em lote diverge do SDK do Earth Engine; usando o serializador do SDK.",
    );
  }
  return rowsTemplateVerdict;
}

/**
 * Como as sub-coleções enfileiradas viram uma resposta.
 *
 * `ee.FeatureCollection([...]).flatten()` junta os recortes antes de avaliar,
 * então tudo o que entrou no pedido volta na mesma resposta e no mesmo formato
 * de um asset sozinho. É essa junção que faz o preço parar de acompanhar o
 * número de períodos — e agora o de camadas: cada ida ao Earth Engine custa
 * cerca de um segundo qualquer que seja o tamanho do que se pede.
 */
setMergedCollectionsEvaluator(async (collections, assetIds) => {
  const templateReads = collections.filter(isAssetRowsRead);
  if (templateReads.length > 0 && templateReads.length !== collections.length) {
    throw new Error(
      "Leitura em lote do Earth Engine misturou o molde com coleções do SDK.",
    );
  }
  const result =
    templateReads.length > 0
      ? await evaluateGeeExpression<EvaluatedFeatureCollection>(
          buildMergedRowsExpression(templateReads),
        )
      : await evaluateGeeObject<EvaluatedFeatureCollection>(
          ee.FeatureCollection([...collections]).flatten(),
        );

  if (!Array.isArray(result?.features)) {
    throw new Error(
      `Resposta inválida do asset estatístico GEE ${assetIds.join(", ")}.`,
    );
  }

  return result.features.map((feature) => feature.properties ?? {});
});

/**
 * Todas as linhas da série estatística para um território, sem filtrar por
 * período.
 *
 * O filtro territorial fica no Earth Engine porque é ele que limita o tamanho
 * da resposta: sem ele viriam as 5.573 linhas municipais. O filtro de período
 * não limita nada — ler um mês do asset do ANA custou 2436 ms e ler os doze
 * meses do mesmo ano custou 2423 ms, porque o preço é do round trip, não do
 * volume. Filtrar por período aqui fazia o painel gastar uma ida ao Earth
 * Engine por período visível ao abrir a camada.
 */
async function loadSeriesLocationRows(
  source: ResolvedGeeStatisticsSource,
  assetIds: readonly string[],
  properties: string[],
  locationKey: string,
): Promise<Record<string, unknown>[]> {
  const locationFilter = buildLocationFilter(source, locationKey);
  // O filtro é o mesmo para todos os assets da série: serializado uma vez aqui
  // e reaproveitado no molde de cada um, em vez de o SDK montar e serializar
  // uma sub-coleção inteira por asset (ver `geeStatisticsRowsExpression`).
  const filterNode = inlineCloudApiExpression(
    ee.Serializer.encodeCloudApi(locationFilter) as CloudApiExpression,
  );
  const useTemplate = rowsTemplateMatchesSdk(locationFilter, filterNode);
  // Sem limitador de concorrência de propósito: `evaluateGeeObject` já segura
  // no máximo 20 leituras simultâneas no processo inteiro
  // (`GEE_COMPUTE_CONCURRENCY`), então um limitador aqui só somaria espera.
  const { rows, unavailableAssetIds, firstError } = await readStatisticsSeries(
    assetIds.map((assetId) => ({
      assetId,
      buildCollection: (ownerTag: number): AssetRowsRead | unknown =>
        useTemplate
          ? { assetId, properties, filter: filterNode, ownerTag }
          : buildAssetRowsCollection(
              assetId,
              properties,
              locationFilter,
              ownerTag,
            ),
    })),
  );

  // Quando nenhum asset responde não é um período que falta, é a fonte que está
  // fora: o erro sobe como antes, porque uma série vazia devolvida em silêncio
  // viraria "sem dados" em toda a camada, sem ninguém notar.
  if (unavailableAssetIds.length === assetIds.length) {
    throw (
      firstError ??
      new Error(
        `Nenhum asset estatístico da série respondeu para ${locationKey}: ${assetIds.join(", ")}.`,
      )
    );
  }

  return rows;
}

/**
 * Seleciona o período entre as linhas já carregadas do território.
 *
 * `data_img` guarda o primeiro dia do mês (`2025-06-01`) nas fontes mensais, o
 * primeiro dia do decêndio (`2025-06-11`, que já é a própria chave) nas
 * decendiais, e `ano` guarda o ano como número nas anuais. Errar essa correspondência faz o
 * painel mostrar o período errado sem nenhum erro, então ela tem teste próprio.
 */
export function matchesStatisticsPeriod(
  source: ResolvedGeeStatisticsSource,
  row: Record<string, unknown>,
  yearKey: string,
): boolean {
  if (source.periodGranularity === "month") {
    return row[source.properties.date] === `${yearKey}-01`;
  }
  if (source.periodGranularity === "dekad") {
    return row[source.properties.date] === yearKey;
  }

  return Number(row[source.properties.year]) === Number(yearKey);
}

/**
 * As linhas da série separadas por período numa passada só.
 *
 * O índice segue a convenção de `matchesStatisticsPeriod`, que continua sendo
 * quem decide: ele só evita testar cada linha contra cada período. Com o Brasil
 * e os 27 estados em 926 decêndios do CDI são 26 mil linhas, e filtrar a série
 * inteira por período levava 7 s de CPU a cada gráfico.
 */
function groupStatisticsRowsByPeriod(
  source: ResolvedGeeStatisticsSource,
  rows: Record<string, unknown>[],
): Map<string, Record<string, unknown>[]> {
  const rowsByPeriod = new Map<string, Record<string, unknown>[]>();

  for (const row of rows) {
    const date = String(row[source.properties.date]);
    const periodKey =
      source.periodGranularity === "year"
        ? String(Number(row[source.properties.year]))
        : source.periodGranularity === "month"
          ? date.replace(/-01$/u, "")
          : date;
    const periodRows = rowsByPeriod.get(periodKey);

    if (periodRows) periodRows.push(row);
    else rowsByPeriod.set(periodKey, [row]);
  }

  return rowsByPeriod;
}

// Um agrupamento por série de linhas em cache, e dentro dela por convenção de
// período (a mesma série pode ser lida por fontes com colunas diferentes). O
// WeakMap solta o agrupamento junto com as linhas quando o cache as descarta.
const rowsByPeriodBySeries = new WeakMap<
  Record<string, unknown>[],
  Map<string, Map<string, Record<string, unknown>[]>>
>();

/**
 * `groupStatisticsRowsByPeriod` guardado para a série: o relatório e o
 * recorte Brasil pedem a série período a período, e cada pedido filtrava a
 * série inteira. No CDI são 26 mil linhas para 926 decêndios em cada um dos
 * 41 recortes agregados: depois de uma tabela mudar, o aquecimento passava
 * mais de 70 s de CPU nesse filtro, com o servidor parado por até 60 s
 * seguidos.
 */
function getStatisticsRowsByPeriod(
  source: ResolvedGeeStatisticsSource,
  rows: Record<string, unknown>[],
): Map<string, Record<string, unknown>[]> {
  const convention = [
    source.periodGranularity,
    source.properties.date,
    source.properties.year,
  ].join("|");
  let bySeries = rowsByPeriodBySeries.get(rows);
  if (!bySeries) {
    bySeries = new Map();
    rowsByPeriodBySeries.set(rows, bySeries);
  }
  let rowsByPeriod = bySeries.get(convention);
  if (!rowsByPeriod) {
    rowsByPeriod = groupStatisticsRowsByPeriod(source, rows);
    bySeries.set(convention, rowsByPeriod);
  }
  return rowsByPeriod;
}

/**
 * Qual leitura do Earth Engine responde por um território.
 *
 * Um estado lê a camada estadual inteira (as 27 UFs) e o Brasil lê o Brasil
 * junto com as mesmas 27 UFs, então o estado sai da leitura do Brasil: quem
 * troca de UF, ou abre o painel nacional e depois escolhe uma, não volta ao
 * Earth Engine. Do mesmo jeito, todos os biomas (ou regiões, ASDs, semiárido)
 * vêm de uma leitura só do nível. `mapGeeStatisticsRows` separa depois só o
 * território pedido.
 *
 * @example
 * getSeriesRowsScope("pe"); // "br"
 * getSeriesRowsScope("3_bioma-caatinga"); // "3_bioma"
 */
function getSeriesRowsScope(locationKey: string): string {
  if (STATE_KEY_PATTERN.test(locationKey) && locationKey in statesObj) {
    return "br";
  }

  return locationKey.match(AGGREGATE_LOCATION_PATTERN)?.[1] ?? locationKey;
}

async function loadCachedSeriesLocationRows(
  source: ResolvedGeeStatisticsSource,
  schema: GeeStatisticsSchema,
  assetIds: readonly string[],
  locationKey: string,
): Promise<Record<string, unknown>[]> {
  const properties = getGeeStatisticsRequestedProperties(source, schema);
  const scope = getSeriesRowsScope(locationKey);
  // O filtro de um nível agregado não depende de qual território do nível foi
  // pedido; o de um estado é o do Brasil, que traz as UFs junto.
  const filterLocationKey = scope === "br" ? "br" : locationKey;
  // Uma série lida sem um asset indisponível também é cacheada: o asset que
  // voltar é percebido pela checagem de alterações das tabelas, que descarta a
  // entrada para a próxima leitura incluí-lo.
  return getOrLoadStatisticsRows(
    buildStatisticsRowsCacheKey(assetIds, scope, properties),
    async () =>
      (MUNICIPALITY_KEY_PATTERN.test(filterLocationKey)
        ? await readMunicipalSeriesFromDisk(
            assetIds,
            properties,
            filterLocationKey,
          )
        : null) ??
      loadSeriesLocationRows(source, assetIds, properties, filterLocationKey),
    assetIds,
  );
}

/**
 * A série de um município lida dos arquivos das tabelas
 * (`municipalTableSnapshot`), em vez do Earth Engine. Só vale se todas as
 * tabelas da série têm arquivo com as colunas pedidas: ler o resto do Earth
 * Engine custaria a mesma ida que ler tudo, então a falta de uma devolve `null`
 * e a série inteira vai ao Earth Engine, como antes.
 */
async function readMunicipalSeriesFromDisk(
  assetIds: readonly string[],
  properties: readonly string[],
  municipalityCode: string,
): Promise<Record<string, unknown>[] | null> {
  const rowsByAsset = await Promise.all(
    assetIds.map((assetId) =>
      readMunicipalTableRows(assetId, municipalityCode, properties),
    ),
  );

  return rowsByAsset.every(
    (rows): rows is Record<string, unknown>[] => rows !== null,
  )
    ? rowsByAsset.flat()
    : null;
}

async function loadGeeStatisticsRows(
  source: ResolvedGeeStatisticsSource,
  schema: GeeStatisticsSchema,
  assetIds: readonly string[],
  yearKey: string,
  locationKey: string,
): Promise<Record<string, unknown>[]> {
  const rows = await loadCachedSeriesLocationRows(
    source,
    schema,
    assetIds,
    locationKey,
  );

  const periodKey =
    source.periodGranularity === "year" ? String(Number(yearKey)) : yearKey;
  return (getStatisticsRowsByPeriod(source, rows).get(periodKey) ?? []).filter(
    (row) => matchesStatisticsPeriod(source, row, yearKey),
  );
}

/**
 * A tabela municipal de valor único adaptada ao mesmo resultado das tabelas
 * classificatórias.
 *
 * A camada precisa ter exatamente uma classe — o indicador em si —, porque o
 * asset traz um número por município e não uma distribuição. Conferir isso aqui
 * evita um painel que soma um vetor de um valor em cima de uma legenda de seis.
 */
async function readMunicipalValueTablePatch(
  source: GeeMunicipalValueTableStatisticsSource,
  yearKey: string,
  locationKey: string,
  classCount: number,
  periodKeys: readonly string[],
): Promise<GeeStatisticsYearResult> {
  if (classCount !== 1) {
    throw new Error(
      `A camada possui ${classCount} classes, mas uma tabela municipal de valor único produz uma só.`,
    );
  }

  const result = await getMunicipalValueTableYearPatch(
    source,
    yearKey,
    locationKey,
    periodKeys,
  );

  return {
    assetId: result.assetIds.join(", "),
    featureCount: Object.keys(result.patch.locations ?? {}).length,
    omittedZeroValueLocationKeys: [],
    patch: result.patch,
    metrics: {},
  };
}

/**
 * O patch territorial de um período, lendo a série inteira de uma vez.
 *
 * `periodKeys` são todos os períodos publicados da camada. Quando vem
 * preenchido, a leitura cobre a série toda em um punhado de pedidos e os demais
 * períodos saem do cache — é o que faz abrir o painel custar uma ida ao Earth
 * Engine em vez de uma por período. Sem ele o comportamento é o antigo, e a
 * leitura cobre só o período pedido.
 *
 * @example
 * await getGeeStatisticsYearPatch("indicearidez", "2020", "br", 5, source, [
 *   "2019",
 *   "2020",
 * ]);
 */
export async function getGeeStatisticsYearPatch(
  panelLayerId: string,
  yearKey: string,
  locationKey: string,
  classCount: number,
  explicitSource?: PublishedGeeStatisticsSource | GeeStatisticsSource | null,
  periodKeys: readonly string[] = [],
): Promise<GeeStatisticsYearResult | null> {
  const source = explicitSource ?? getGeeStatisticsSource(panelLayerId);

  if (!source) {
    return null;
  }

  // Uma planilha não passa por aqui: ela é lida por
  // `municipalSpreadsheetRepository`, antes de qualquer inicialização do Earth
  // Engine. Esta recusa existe para o caso de uma fonte de planilha chegar por
  // um caminho novo — melhor um erro nomeado que um `undefined.assetId`.
  if (isMunicipalSpreadsheetSource(source)) {
    throw new Error(
      `A camada ${panelLayerId} usa uma planilha como fonte estatística e não deve ser lida pelo Earth Engine.`,
    );
  }

  await initializeGee();

  if (isGeeMunicipalValueTableSource(source)) {
    return readMunicipalValueTablePatch(
      source,
      yearKey,
      locationKey,
      classCount,
      periodKeys,
    );
  }

  const resolvedSource = resolveGeeStatisticsSource(source, yearKey);
  const seriesAssetIds = resolveSeriesAssetIds(
    source,
    periodKeys,
    resolvedSource.assetId,
  );
  const schema = await getGeeStatisticsSchema(
    resolvedSource,
    "sourceRevision" in source && typeof source.sourceRevision === "string"
      ? source.sourceRevision
      : undefined,
    seriesAssetIds,
  );

  if (schema.percentageProperties.length !== classCount) {
    throw new Error(
      `Asset estatístico ${resolvedSource.assetId} possui ${schema.percentageProperties.length} classes, mas a camada possui ${classCount}.`,
    );
  }

  const rows = await loadGeeStatisticsRows(
    resolvedSource,
    schema,
    seriesAssetIds,
    yearKey,
    locationKey,
  );
  return mapGeeStatisticsRows(
    resolvedSource,
    schema,
    yearKey,
    locationKey,
    rows,
    classCount,
  );
}

/**
 * A série inteira de um território num patch só, para o gráfico temporal.
 *
 * O gráfico pedia um período por requisição. Numa série decendial são 926
 * períodos (o CDI, de 2001 a 2026), e pedir todos deixava metade sem resposta;
 * só que a leitura no Earth Engine já é da série inteira, então o custo estava
 * nas requisições, não nos dados. Cada período leva apenas os valores do
 * território pedido: com os 27 estados que acompanham o Brasil, a resposta
 * passaria de 1 MB.
 *
 * Um período que não se converte (classe que não soma 100%, localidade
 * duplicada) fica de fora do gráfico em vez de derrubar os outros, do mesmo
 * jeito que falharia sozinho no pedido por período.
 *
 * @example
 * await getGeeStatisticsSeriesPatch("cdi", "br", 6, source, ["2026-09-01"]);
 */
export async function getGeeStatisticsSeriesPatch(
  panelLayerId: string,
  locationKey: string,
  classCount: number,
  source: PublishedGeeStatisticsSource,
  periodKeys: readonly string[],
): Promise<CompactTerritorialAnalysisDatasetPatch> {
  const latestPeriodKey = periodKeys.at(-1);

  if (
    !latestPeriodKey ||
    isMunicipalSpreadsheetSource(source) ||
    isGeeMunicipalValueTableSource(source)
  ) {
    throw new Error(
      `A camada ${panelLayerId} não tem uma série do Earth Engine para o gráfico temporal.`,
    );
  }

  await initializeGee();

  const latestSource = resolveGeeStatisticsSource(source, latestPeriodKey);
  const seriesAssetIds = resolveSeriesAssetIds(
    source,
    periodKeys,
    latestSource.assetId,
  );
  const schema = await getGeeStatisticsSchema(
    latestSource,
    source.sourceRevision,
    seriesAssetIds,
  );

  if (schema.percentageProperties.length !== classCount) {
    throw new Error(
      `Asset estatístico ${latestSource.assetId} possui ${schema.percentageProperties.length} classes, mas a camada possui ${classCount}.`,
    );
  }

  const rows = await loadCachedSeriesLocationRows(
    latestSource,
    schema,
    seriesAssetIds,
    locationKey,
  );
  const rowsByPeriod = groupStatisticsRowsByPeriod(latestSource, rows);
  const years: NonNullable<CompactTerritorialAnalysisDatasetPatch["years"]> =
    {};

  for (const periodKey of periodKeys) {
    try {
      const periodSource = resolveGeeStatisticsSource(source, periodKey);
      const { patch } = mapGeeStatisticsRows(
        periodSource,
        schema,
        periodKey,
        locationKey,
        (rowsByPeriod.get(periodKey) ?? []).filter((row) =>
          matchesStatisticsPeriod(periodSource, row, periodKey),
        ),
        classCount,
      );
      const values = patch.years?.[periodKey]?.values?.[locationKey];

      if (values) {
        years[periodKey] = {
          valuesScale: 1,
          values: { [locationKey]: values },
        };
      }
    } catch (error) {
      console.warn(
        `[geeStatistics] Período ${panelLayerId}/${periodKey}/${locationKey} fora do gráfico temporal.`,
        error,
      );
    }
  }

  return { schemaVersion: 1, type: "territorial-compact", years };
}

/**
 * O filtro do Earth Engine que separa um período, pela mesma convenção de
 * `matchesStatisticsPeriod`. O ano aceita número ou texto porque a coluna
 * `ano` não tem o mesmo tipo em todas as tabelas.
 */
function buildPeriodFilter(
  source: ResolvedGeeStatisticsSource,
  yearKey: string,
) {
  if (source.periodGranularity === "month") {
    return ee.Filter.eq(source.properties.date, `${yearKey}-01`);
  }
  if (source.periodGranularity === "dekad") {
    return ee.Filter.eq(source.properties.date, yearKey);
  }

  return ee.Filter.or(
    ee.Filter.eq(source.properties.year, Number(yearKey)),
    ee.Filter.eq(source.properties.year, yearKey),
  );
}

/**
 * As linhas municipais de um ou mais períodos, numa ida só ao Earth Engine.
 *
 * Vai por `reduceColumns`, e não pela coleção: o Brasil tem 5.573 linhas
 * municipais e o Earth Engine recusa devolver uma coleção com mais de 5.000. A
 * resposta em colunas também sai menor — ~300 KB no Monitor de Secas, medido
 * em outubro de 2026. Uma linha com célula vazia é descartada pelo redutor, o
 * que aqui só tira aquele município da lista.
 */
async function loadPeriodMunicipalityRows(
  source: ResolvedGeeStatisticsSource,
  periodKeys: readonly string[],
  columns: string[],
): Promise<Record<string, unknown>[]> {
  const result = await evaluateGeeObject<{ list?: unknown[][] }>(
    ee
      .FeatureCollection(source.assetId)
      .filter(
        ee.Filter.and(
          ee.Filter.eq(source.properties.level, "7_Municipio"),
          periodKeys.length === 1
            ? buildPeriodFilter(source, periodKeys[0])
            : ee.Filter.or(
                ...periodKeys.map((periodKey) =>
                  buildPeriodFilter(source, periodKey),
                ),
              ),
        ),
      )
      .reduceColumns(ee.Reducer.toList(columns.length), columns),
  );

  if (!Array.isArray(result?.list)) {
    throw new Error(
      `Resposta inválida do asset estatístico GEE ${source.assetId} ao ler os municípios de ${periodKeys.join(", ")}.`,
    );
  }

  return result.list.map((cells) =>
    Object.fromEntries(columns.map((column, index) => [column, cells[index]])),
  );
}

/**
 * A distribuição de cada município entre as linhas de um período. Um município
 * com linha inválida fica de fora em vez de derrubar os outros.
 */
function toMunicipalityDistributions(
  source: ResolvedGeeStatisticsSource,
  schema: GeeStatisticsSchema,
  yearKey: string,
  rows: Record<string, unknown>[],
): Record<string, number[]> {
  const codeProperty = source.properties.municipalityCode;
  const values: Record<string, number[]> = {};

  for (const row of rows) {
    const code = normalizeText(row[codeProperty]);
    if (!MUNICIPALITY_KEY_PATTERN.test(code)) continue;

    try {
      const distribution = schema.percentageProperties.map((property) =>
        toFiniteNumber(row[property], `${code}/${yearKey}/${property}`),
      );
      if (validatePercentageDistribution(source, code, yearKey, distribution)) {
        values[code] = distribution;
      }
    } catch {
      continue;
    }
  }

  return values;
}

async function getMunicipalitiesSchema(
  source: GeeFeatureCollectionStatisticsSource,
  resolvedSource: ResolvedGeeStatisticsSource,
  classCount: number,
  periodKeys: readonly string[],
): Promise<GeeStatisticsSchema> {
  const schema = await getGeeStatisticsSchema(
    resolvedSource,
    "sourceRevision" in source && typeof source.sourceRevision === "string"
      ? source.sourceRevision
      : undefined,
    resolveSeriesAssetIds(source, periodKeys, resolvedSource.assetId),
  );

  if (schema.percentageProperties.length !== classCount) {
    throw new Error(
      `Asset estatístico ${resolvedSource.assetId} possui ${schema.percentageProperties.length} classes, mas a camada possui ${classCount}.`,
    );
  }

  return schema;
}

/**
 * A distribuição de cada município num período, para a lista "Territórios por
 * classificação" de um estado, bioma, Semiárido ou ASD.
 *
 * Vem do arquivo do período gerado no deploy, quando há um da mesma tabela.
 * Sem ele, lê o país inteiro no Earth Engine e não só o recorte pedido: custa
 * o mesmo (~2 s, medido no ANA e no CDI) e fica no cache de linhas, então
 * trocar de recorte no mesmo período não volta ao Earth Engine. Um município
 * com linha inválida fica fora da lista em vez de derrubá-la — no painel do
 * município o mesmo erro continua aparecendo.
 *
 * Uma tabela de valor único devolve um valor por município, lido por
 * `getMunicipalValueTableMunicipalitiesYearValues`.
 *
 * @example
 * (await getGeeStatisticsMunicipalitiesYearValues("anaseca", "2025-06", 6, source))?.["2507507"];
 * // [0, 100, 0, 0, 0, 0]
 */
export async function getGeeStatisticsMunicipalitiesYearValues(
  panelLayerId: string,
  yearKey: string,
  classCount: number,
  explicitSource?: PublishedGeeStatisticsSource | GeeStatisticsSource | null,
  periodKeys: readonly string[] = [],
): Promise<Record<string, number[]> | null> {
  const source = explicitSource ?? getGeeStatisticsSource(panelLayerId);

  if (!source || isMunicipalSpreadsheetSource(source)) {
    return null;
  }

  if (!isGeeMunicipalValueTableSource(source)) {
    const snapshot = await readMunicipalStatisticsSnapshot(
      panelLayerId,
      yearKey,
      {
        assetId: resolveGeeStatisticsSource(source, yearKey).assetId,
        sourceRevision:
          "sourceRevision" in source &&
          typeof source.sourceRevision === "string"
            ? source.sourceRevision
            : null,
        classCount,
      },
    );
    if (snapshot) return snapshot;
  }

  await initializeGee();

  if (isGeeMunicipalValueTableSource(source)) {
    return getMunicipalValueTableMunicipalitiesYearValues(source, yearKey);
  }

  const resolvedSource = resolveGeeStatisticsSource(source, yearKey);
  const schema = await getMunicipalitiesSchema(
    source,
    resolvedSource,
    classCount,
    periodKeys,
  );

  const columns = [
    resolvedSource.properties.municipalityCode,
    ...schema.percentageProperties,
  ];
  const rows = await getOrLoadStatisticsRows(
    buildStatisticsRowsCacheKey(
      [resolvedSource.assetId],
      `7_municipio@${yearKey}`,
      columns,
    ),
    () => loadPeriodMunicipalityRows(resolvedSource, [yearKey], columns),
    [resolvedSource.assetId],
    MUNICIPALITIES_BY_PERIOD_LIMIT,
  );

  return toMunicipalityDistributions(resolvedSource, schema, yearKey, rows);
}

/**
 * A distribuição de cada município em vários períodos de um mesmo asset, numa
 * ida só ao Earth Engine. É o que o deploy grava nos arquivos que
 * `getGeeStatisticsMunicipalitiesYearValues` lê primeiro.
 *
 * Ler período a período levava ~7 min para todos os índices: são 927 decêndios
 * só no CDI. O CDI tem uma tabela por ano, e os 36 decêndios dela saem juntos
 * em ~4,5 s (12 MB). Não passa pelo cache de linhas, que não é para respostas
 * desse tamanho.
 *
 * @example
 * await readGeeStatisticsMunicipalitiesAssetValues(source, 7, ["2010-01-01", "2010-01-11"], periodKeys);
 * // Map { "2010-01-01" => { "2507507": [...] }, "2010-01-11" => { ... } }
 */
export async function readGeeStatisticsMunicipalitiesAssetValues(
  source: GeeFeatureCollectionStatisticsSource,
  classCount: number,
  assetPeriodKeys: readonly string[],
  periodKeys: readonly string[],
): Promise<Map<string, Record<string, number[]>>> {
  await initializeGee();

  const resolvedSource = resolveGeeStatisticsSource(source, assetPeriodKeys[0]);
  const schema = await getMunicipalitiesSchema(
    source,
    resolvedSource,
    classCount,
    periodKeys,
  );
  const periodProperty =
    resolvedSource.periodGranularity === "year"
      ? resolvedSource.properties.year
      : resolvedSource.properties.date;
  const rowsByPeriod = groupStatisticsRowsByPeriod(
    resolvedSource,
    await loadPeriodMunicipalityRows(resolvedSource, assetPeriodKeys, [
      periodProperty,
      resolvedSource.properties.municipalityCode,
      ...schema.percentageProperties,
    ]),
  );

  return new Map(
    assetPeriodKeys.map((periodKey) => [
      periodKey,
      toMunicipalityDistributions(
        resolvedSource,
        schema,
        periodKey,
        (rowsByPeriod.get(periodKey) ?? []).filter((row) =>
          matchesStatisticsPeriod(resolvedSource, row, periodKey),
        ),
      ),
    ]),
  );
}

/**
 * As tabelas e as colunas que a série de uma camada lê para um município — as
 * mesmas de `getGeeStatisticsYearPatch`. É o que o deploy grava em disco,
 * tabela por tabela, para o relatório do município não ir ao Earth Engine.
 *
 * Devolve `null` para as fontes que não são tabelas de linhas por território.
 *
 * @example
 * await describeGeeStatisticsMunicipalTables(source, ["2024", "2025"]);
 * // { assetIds: ["projects/x/t_2024", "projects/x/t_2025"], layout: { columns: [...], ... } }
 */
export async function describeGeeStatisticsMunicipalTables(
  source: PublishedGeeStatisticsSource | GeeStatisticsSource,
  periodKeys: readonly string[],
): Promise<{ assetIds: string[]; layout: MunicipalTableLayout } | null> {
  const latestPeriodKey = periodKeys.at(-1);
  if (
    !latestPeriodKey ||
    isMunicipalSpreadsheetSource(source) ||
    isGeeMunicipalValueTableSource(source)
  ) {
    return null;
  }

  await initializeGee();

  const resolvedSource = resolveGeeStatisticsSource(source, latestPeriodKey);
  const assetIds = resolveSeriesAssetIds(
    source,
    periodKeys,
    resolvedSource.assetId,
  );
  const schema = await getGeeStatisticsSchema(
    resolvedSource,
    "sourceRevision" in source && typeof source.sourceRevision === "string"
      ? source.sourceRevision
      : undefined,
    assetIds,
  );

  return {
    assetIds,
    layout: {
      columns: getGeeStatisticsRequestedProperties(resolvedSource, schema),
      levelProperty: resolvedSource.properties.level,
      municipalityCodeProperty: resolvedSource.properties.municipalityCode,
    },
  };
}

/**
 * Todas as linhas municipais de uma tabela, numa ida só ao Earth Engine, como
 * uma lista de células por linha na ordem de `layout.columns`.
 *
 * Vai por `reduceColumns` pelo mesmo motivo de `loadPeriodMunicipalityRows`
 * (o Earth Engine recusa devolver mais de 5.000 linhas como coleção). O redutor
 * descarta a linha que tem alguma célula vazia, e a leitura de um município
 * pela coleção a devolveria: por isso a contagem vem junto, e uma tabela com
 * linha descartada falha aqui em vez de virar um arquivo com município faltando.
 *
 * @example
 * await readGeeStatisticsMunicipalTable("projects/x/t_2024", layout);
 * // [["7_Municipio", "Sousa", "2516201", "PB", 2024, ...], ...]
 */
export async function readGeeStatisticsMunicipalTable(
  assetId: string,
  layout: MunicipalTableLayout,
): Promise<unknown[][]> {
  await initializeGee();

  const municipalRows = ee
    .FeatureCollection(assetId)
    .filter(ee.Filter.eq(layout.levelProperty, "7_Municipio"));
  const result = await evaluateGeeObject<{
    rows?: { list?: unknown[][] };
    count?: number;
  }>(
    ee.Dictionary({
      rows: municipalRows.reduceColumns(
        ee.Reducer.toList(layout.columns.length),
        layout.columns,
      ),
      count: municipalRows.size(),
    }),
  );
  const rows = result?.rows?.list;

  if (!Array.isArray(rows)) {
    throw new Error(
      `Resposta inválida do asset estatístico GEE ${assetId} ao ler a tabela municipal.`,
    );
  }
  if (rows.length !== result.count) {
    throw new Error(
      `A tabela ${assetId} tem ${result.count} linhas municipais, mas só ${rows.length} sem célula vazia nas colunas ${layout.columns.join(", ")}.`,
    );
  }

  return rows;
}

/**
 * Lê de antemão as colunas da série de uma camada, para que o primeiro painel
 * ou relatório depois de um deploy não pague essa leitura.
 *
 * As colunas ficam guardadas na memória do processo, que começa vazia a cada
 * deploy: antes, o primeiro relatório depois dele perguntava as colunas de cada
 * camada no próprio clique, uma ida ao Earth Engine por camada antes de ler
 * qualquer número. A chave do cache é a mesma de `getGeeStatisticsYearPatch`,
 * então a leitura daqui serve direto para ele.
 *
 * @example
 * await preloadGeeStatisticsSchema(layer.statisticsSource, ["2024", "2025"]);
 */
export async function preloadGeeStatisticsSchema(
  source: PublishedGeeStatisticsSource | GeeStatisticsSource,
  periodKeys: readonly string[],
): Promise<void> {
  const periodKey = periodKeys.at(-1);
  if (
    !periodKey ||
    isMunicipalSpreadsheetSource(source) ||
    isGeeMunicipalValueTableSource(source)
  ) {
    return;
  }

  await initializeGee();

  const resolvedSource = resolveGeeStatisticsSource(source, periodKey);
  await getGeeStatisticsSchema(
    resolvedSource,
    "sourceRevision" in source && typeof source.sourceRevision === "string"
      ? source.sourceRevision
      : undefined,
    resolveSeriesAssetIds(source, periodKeys, resolvedSource.assetId),
  );
}

export function clearGeeStatisticsSchemaCacheForTests(): void {
  propertyNamesBySourceRevision.clear();
}

/**
 * Fixa a conferência do molde da leitura em lote. Os testes usam um Earth
 * Engine falso, sem serializador de verdade para comparar; `null` volta a
 * conferir na próxima leitura.
 */
export function setRowsTemplateVerdictForTests(verdict: boolean | null): void {
  rowsTemplateVerdict = verdict;
}

export function clearGeeStatisticsSchemaCache(sourceRevision?: string): void {
  if (!sourceRevision) {
    propertyNamesBySourceRevision.clear();
    return;
  }
  const prefix = `${sourceRevision}::`;
  for (const key of propertyNamesBySourceRevision.keys()) {
    if (key.startsWith(prefix)) propertyNamesBySourceRevision.delete(key);
  }
}
