import "server-only";

import type {
  IndexCatalogConfig,
  IndexCatalogItem,
  IndexCatalogTranslations,
} from "@/types/indexCatalog";
import {
  isManagedCatalogConfig,
  isPresentationManagedCatalogConfig,
} from "@/types/indexCatalog";
import { reconcileCatalogPublicationStatus } from "@/utils/indexCatalog";

const CONTENTFUL_RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const DEFAULT_LOCALE = "en-US";

/**
 * Campos `Object` que o catálogo escreve no `panelLayer` e que o content type
 * precisa ter antes da primeira escrita — o Contentful rejeita uma entry com
 * campo desconhecido, e sem `reportConfig` o índice publicado seguiria
 * dependendo de uma seção no Google Docs para ter texto no relatório.
 */
const CATALOG_PANEL_LAYER_FIELDS = [
  { id: "catalogConfig", name: "Configuração do catálogo" },
  { id: "statisticsSource", name: "Fonte estatística GEE" },
  { id: "reportConfig", name: "Texto do Relatório Automático" },
  { id: "forecastFacets", name: "Filtros da previsão climática" },
  { id: "sourceGroup", name: "Mesmo índice, outras fontes" },
] as const;

/**
 * O endereço do botão "Saiba mais". É texto, e não `Object`, para o editor do
 * Contentful mostrar um campo de link comum; o padrão recusa um `javascript:`
 * digitado direto lá, que o catálogo já recusaria.
 */
const LEARN_MORE_URL_FIELD = {
  id: "learnMoreUrl",
  name: "Link do Saiba mais",
  type: "Symbol",
  localized: false,
  required: false,
  validations: [{ regexp: { pattern: "^https?://\\S+$", flags: "i" } }],
  disabled: false,
  omitted: false,
};

/**
 * Inglês e espanhol do índice. São campos comuns, e não um `Object`, para quem
 * abre a entry no Contentful achar o texto sem ler JSON; só os rótulos das
 * classes, que são uma lista, ficam num `Object` por idioma.
 */
export const TRANSLATION_PANEL_LAYER_FIELDS = [
  { id: "nameEn", name: "Nome da visualização (inglês)", type: "Symbol" },
  { id: "nameEs", name: "Nome da visualização (espanhol)", type: "Symbol" },
  { id: "descriptionEn", name: "descrição (inglês)", type: "Text" },
  { id: "descriptionEs", name: "descrição (espanhol)", type: "Text" },
  { id: "classLabelsEn", name: "Rótulos das classes (inglês)", type: "Object" },
  {
    id: "classLabelsEs",
    name: "Rótulos das classes (espanhol)",
    type: "Object",
  },
] as const;

/** Falha da CMA com o status, para o health check dizer qual foi. */
export class ContentfulManagementError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** O corpo que o Contentful mandou, para o log; não vai para a tela. */
    readonly responseBody?: string,
  ) {
    super(message);
  }
}

export interface ContentfulManagementConfig {
  spaceId: string;
  environment: string;
  managementToken: string;
}

interface ContentfulSys {
  id: string;
  version: number;
  publishedAt?: string;
  firstPublishedAt?: string;
  publishedVersion?: number;
  contentType?: {
    sys?: {
      id?: string;
    };
  };
}

export interface ContentfulManagementEntry {
  sys: ContentfulSys;
  fields: Record<string, Record<string, unknown> | undefined>;
}

interface ContentfulContentType {
  sys: {
    id: string;
    version: number;
  };
  name: string;
  description?: string;
  displayField?: string;
  fields: Array<
    Record<string, unknown> & {
      id: string;
      required?: boolean;
    }
  >;
}

function requiredEnv(primary: string, fallback?: string) {
  const value = process.env[primary] ?? (fallback ? process.env[fallback] : "");

  if (!value) {
    throw new Error(
      `Variável obrigatória ausente: ${primary}${fallback ? ` ou ${fallback}` : ""}.`,
    );
  }

  return value;
}

export function getContentfulManagementConfig(): ContentfulManagementConfig {
  return {
    spaceId: requiredEnv(
      "CONTENTFUL_SPACE_ID",
      "NEXT_PUBLIC_CONTENTFUL_SPACE_ID",
    ),
    environment:
      process.env.CONTENTFUL_ENVIRONMENT ??
      process.env.NEXT_PUBLIC_CONTENTFUL_ENVIRONMENT ??
      "master",
    managementToken: requiredEnv("CONTENTFUL_MANAGEMENT_TOKEN"),
  };
}

function managementBaseUrl(config: ContentfulManagementConfig) {
  return `https://api.contentful.com/spaces/${config.spaceId}/environments/${config.environment}`;
}

export async function contentfulManagementFetch<T>(
  path: string,
  init: RequestInit,
  context: string,
  attempt = 1,
): Promise<T> {
  const config = getContentfulManagementConfig();
  const response = await fetch(`${managementBaseUrl(config)}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${config.managementToken}`,
      ...(init.headers ?? {}),
    },
    cache: "no-store",
  });
  const text = await response.text();

  if (!response.ok) {
    if (CONTENTFUL_RETRYABLE_STATUS.has(response.status) && attempt < 5) {
      const retrySeconds = Number(
        response.headers.get("x-contentful-ratelimit-reset"),
      );
      const delayMs = Number.isFinite(retrySeconds)
        ? Math.max(retrySeconds * 1000, 1_000)
        : attempt * 1_000;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return contentfulManagementFetch<T>(path, init, context, attempt + 1);
    }

    // A causa é a mesma em qualquer chamada, e quem lê é quem usa o catálogo.
    if (response.status === 401) {
      throw new ContentfulManagementError(
        401,
        `O Contentful recusou a chave que o SEDES usa para editar o catálogo (CONTENTFUL_MANAGEMENT_TOKEN). Ela venceu ou foi revogada, e o catálogo fica parado até a equipe de desenvolvimento gerar uma chave nova no Contentful e trocá-la no servidor.`,
        text.slice(0, 1_000),
      );
    }

    throw new ContentfulManagementError(
      response.status,
      `${context} falhou com status ${response.status}: ${text.slice(0, 1_000)}`,
    );
  }

  return (text ? JSON.parse(text) : null) as T;
}

/**
 * Confere se o Contentful ainda aceita a chave de gestão, com a chamada mais
 * leve que o catálogo faz. Em 01/12/2026 a chave deixou de valer e o catálogo
 * parou sem aviso; o health check usa isto para o monitor avisar.
 */
export async function verifyContentfulManagementToken() {
  await contentfulManagementFetch(
    "/locales?limit=1",
    { method: "GET" },
    "Verificação da chave de gestão do Contentful",
  );
}

let defaultLocalePromise: Promise<string> | null = null;

export function getContentfulDefaultLocale() {
  defaultLocalePromise ??= contentfulManagementFetch<{
    items?: Array<{ code?: string; default?: boolean }>;
  }>("/locales", { method: "GET" }, "Consulta de locales do Contentful")
    .then(
      (response) =>
        response.items?.find((locale) => locale.default)?.code ??
        DEFAULT_LOCALE,
    )
    .catch((error) => {
      defaultLocalePromise = null;
      throw error;
    });

  return defaultLocalePromise;
}

function localized(value: unknown, locale: string) {
  return { [locale]: value };
}

export function getLocalizedEntryField<T>(
  entry: ContentfulManagementEntry,
  fieldId: string,
  locale: string,
): T | undefined {
  return entry.fields[fieldId]?.[locale] as T | undefined;
}

/**
 * Contentful manda: uma entry sem `publishedAt` não está no Monitoramento,
 * mesmo que o catálogo tenha guardado `status: "published"`. Devolver o config
 * reconciliado é o que deixa o resto do serviço (inclusive `assertPublishable`)
 * enxergar o estado real em vez da memória do catálogo.
 */
function toReconciledCatalogConfig(
  config: IndexCatalogConfig | undefined,
  published: boolean,
) {
  if (!isManagedCatalogConfig(config)) {
    return null;
  }

  return {
    ...config,
    status: reconcileCatalogPublicationStatus(config, published),
  };
}

function readTranslations(
  entry: ContentfulManagementEntry,
  locale: string,
): IndexCatalogTranslations {
  const translations: IndexCatalogTranslations = {};
  for (const [language, suffix] of [
    ["en", "En"],
    ["es", "Es"],
  ] as const) {
    const translation = {
      name: getLocalizedEntryField<string>(entry, `name${suffix}`, locale),
      description: getLocalizedEntryField<string>(
        entry,
        `description${suffix}`,
        locale,
      ),
      classLabels: getLocalizedEntryField<Record<string, string>>(
        entry,
        `classLabels${suffix}`,
        locale,
      ),
    };
    translations[language] = Object.fromEntries(
      Object.entries(translation).filter(([, value]) => value != null),
    );
  }
  return translations;
}

/** Os rótulos de classe que a plataforma mostra hoje para o índice. */
function readClassLabels(
  entry: ContentfulManagementEntry,
  locale: string,
): string[] {
  const imageData = getLocalizedEntryField<{
    classes?: Array<{ label?: unknown } | null>;
  }>(entry, "imageData", locale);
  const labels = (imageData?.classes ?? []).flatMap((item) =>
    typeof item?.label === "string" && item.label.trim() ? [item.label] : [],
  );
  return [...new Set(labels)];
}

function toCatalogItem(
  entry: ContentfulManagementEntry,
  locale: string,
): IndexCatalogItem {
  const config = getLocalizedEntryField<IndexCatalogConfig>(
    entry,
    "catalogConfig",
    locale,
  );
  const published = Boolean(entry.sys.publishedAt);
  const hasUnpublishedChanges = Boolean(
    published &&
    typeof entry.sys.publishedVersion === "number" &&
    entry.sys.version > entry.sys.publishedVersion + 1,
  );

  const managedConfig = toReconciledCatalogConfig(config, published);
  const effectiveConfig = managedConfig ?? config;
  return {
    entryId: entry.sys.id,
    panelLayerId:
      getLocalizedEntryField<string>(entry, "id", locale) ??
      config?.panelLayerId ??
      "",
    name:
      getLocalizedEntryField<string>(entry, "name", locale) ??
      (typeof config?.name === "string" ? config.name : undefined) ??
      "Índice sem nome",
    description:
      getLocalizedEntryField<string>(entry, "description", locale) ??
      (typeof config?.description === "string"
        ? config.description
        : undefined) ??
      "",
    category:
      getLocalizedEntryField<string>(entry, "category", locale) ??
      (typeof config?.category === "string" ? config.category : undefined),
    // A posição pedida no catálogo vem antes da que está publicada: ela é o que
    // o formulário tem de reabrir mostrando, e é sobre ela que o aviso de
    // posição ocupada precisa avisar. O número em vigor continua no campo da
    // entry, e é ele que a publicação troca (`resolvePanelPositionPlan`).
    panelPosition:
      (typeof effectiveConfig?.panelPosition === "number"
        ? effectiveConfig.panelPosition
        : undefined) ??
      getLocalizedEntryField<number>(entry, "panelPosition", locale),
    published,
    everPublished: Boolean(entry.sys.firstPublishedAt ?? entry.sys.publishedAt),
    hasUnpublishedChanges,
    measurementUnit: getLocalizedEntryField<string>(
      entry,
      "measurementUnit",
      locale,
    ),
    learnMoreUrl: getLocalizedEntryField<string>(entry, "learnMoreUrl", locale),
    translations: readTranslations(entry, locale),
    classLabels: readClassLabels(entry, locale),
    catalogManaged: Boolean(managedConfig),
    managedScope: managedConfig
      ? isPresentationManagedCatalogConfig(managedConfig)
        ? "presentation"
        : "full"
      : null,
    status: managedConfig
      ? published && !hasUnpublishedChanges
        ? "published"
        : managedConfig.status
      : "legacy",
    ...(effectiveConfig ? { catalogConfig: effectiveConfig } : {}),
  };
}

export async function listCatalogEntries() {
  const locale = await getContentfulDefaultLocale();
  const entries: ContentfulManagementEntry[] = [];
  const limit = 100;

  for (let skip = 0; ; skip += limit) {
    const params = new URLSearchParams({
      content_type: "panelLayer",
      limit: String(limit),
      skip: String(skip),
      order: "fields.name",
    });
    const response = await contentfulManagementFetch<{
      total?: number;
      items?: ContentfulManagementEntry[];
    }>(
      `/entries?${params.toString()}`,
      { method: "GET" },
      "Listagem do catálogo",
    );
    const page = response.items ?? [];
    entries.push(...page);

    if (page.length === 0 || entries.length >= (response.total ?? 0)) {
      break;
    }
  }

  return entries.map((entry) => toCatalogItem(entry, locale));
}

export async function getManagementEntry(entryId: string) {
  return contentfulManagementFetch<ContentfulManagementEntry>(
    `/entries/${encodeURIComponent(entryId)}`,
    { method: "GET" },
    `Leitura da entry ${entryId}`,
  );
}

export async function getCatalogEntry(entryId: string) {
  const [entry, locale] = await Promise.all([
    getManagementEntry(entryId),
    getContentfulDefaultLocale(),
  ]);
  return {
    entry,
    locale,
    item: toCatalogItem(entry, locale),
  };
}

export async function createPanelLayerDraft(fields: Record<string, unknown>) {
  const locale = await getContentfulDefaultLocale();
  return contentfulManagementFetch<ContentfulManagementEntry>(
    "/entries",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/vnd.contentful.management.v1+json",
        "X-Contentful-Content-Type": "panelLayer",
      },
      body: JSON.stringify({
        fields: Object.fromEntries(
          Object.entries(fields).flatMap(([key, value]) =>
            value === undefined ? [] : [[key, localized(value, locale)]],
          ),
        ),
      }),
    },
    "Criação do rascunho de índice",
  );
}

export async function patchManagementEntry(
  entry: ContentfulManagementEntry,
  fields: Record<string, unknown>,
) {
  const locale = await getContentfulDefaultLocale();
  const nextFields = { ...entry.fields };

  for (const [fieldId, value] of Object.entries(fields)) {
    if (value === undefined) {
      delete nextFields[fieldId];
      continue;
    }

    nextFields[fieldId] = localized(value, locale);
  }

  return contentfulManagementFetch<ContentfulManagementEntry>(
    `/entries/${encodeURIComponent(entry.sys.id)}`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/vnd.contentful.management.v1+json",
        "X-Contentful-Version": String(entry.sys.version),
      },
      body: JSON.stringify({ fields: nextFields }),
    },
    `Atualização da entry ${entry.sys.id}`,
  );
}

export async function publishManagementEntry(entry: ContentfulManagementEntry) {
  return contentfulManagementFetch<ContentfulManagementEntry>(
    `/entries/${encodeURIComponent(entry.sys.id)}/published`,
    {
      method: "PUT",
      headers: {
        "X-Contentful-Version": String(entry.sys.version),
      },
    },
    `Publicação da entry ${entry.sys.id}`,
  );
}

export async function unpublishManagementEntry(
  entry: ContentfulManagementEntry,
) {
  if (!entry.sys.publishedAt) {
    return entry;
  }

  return contentfulManagementFetch<ContentfulManagementEntry>(
    `/entries/${encodeURIComponent(entry.sys.id)}/published`,
    {
      method: "DELETE",
      headers: {
        "X-Contentful-Version": String(entry.sys.version),
      },
    },
    `Despublicação da entry ${entry.sys.id}`,
  );
}

export async function deleteManagementEntry(entry: ContentfulManagementEntry) {
  await contentfulManagementFetch<null>(
    `/entries/${encodeURIComponent(entry.sys.id)}`,
    {
      method: "DELETE",
      headers: {
        "X-Contentful-Version": String(entry.sys.version),
      },
    },
    `Exclusão da entry ${entry.sys.id}`,
  );
}

const OPTIONAL_PANEL_LAYER_FIELDS = new Set(["previewMap", "measurementUnit"]);

/**
 * Escalas que `inferTimeScale` pode gravar em `timeScale`. O campo nasceu com
 * uma lista fechada ("Mensal" e "Anual"), e o Contentful recusa publicar uma
 * entry com valor fora dela — foi o que barrou o primeiro índice decendial.
 */
const CATALOG_TIME_SCALES = ["Anual", "Mensal", "Decendial"];

function missingTimeScales(field: Record<string, unknown> | undefined) {
  const validations = (field?.validations ?? []) as Array<{ in?: unknown[] }>;
  const allowed = validations.find((validation) =>
    Array.isArray(validation.in),
  )?.in;
  if (!allowed) return [];
  return CATALOG_TIME_SCALES.filter((scale) => !allowed.includes(scale));
}

function withTimeScales(field: Record<string, unknown>, scales: string[]) {
  const validations = (field.validations ?? []) as Array<{ in?: unknown[] }>;
  return {
    ...field,
    validations: validations.map((validation) =>
      Array.isArray(validation.in)
        ? { ...validation, in: [...validation.in, ...scales] }
        : validation,
    ),
  };
}

export async function ensureIndexCatalogContentModel() {
  const contentType = await contentfulManagementFetch<ContentfulContentType>(
    "/content_types/panelLayer",
    { method: "GET" },
    "Leitura do content type panelLayer",
  );
  const existing = new Set(contentType.fields.map((field) => field.id));
  const missing = CATALOG_PANEL_LAYER_FIELDS.filter(
    (field) => !existing.has(field.id),
  );
  const previewMap = contentType.fields.find(
    (field) => field.id === "previewMap",
  );
  const needsOptionalPreview = Boolean(previewMap?.required);
  // Um índice sem unidade (IDH) grava `measurementUnit` vazio, e o Contentful
  // recusa publicar uma entry com campo obrigatório em branco.
  const measurementUnit = contentType.fields.find(
    (field) => field.id === "measurementUnit",
  );
  const needsOptionalUnit = Boolean(measurementUnit?.required);
  const timeScalesToAllow = missingTimeScales(
    contentType.fields.find((field) => field.id === "timeScale"),
  );
  const needsLearnMoreUrl = !existing.has(LEARN_MORE_URL_FIELD.id);
  const missingTranslations = TRANSLATION_PANEL_LAYER_FIELDS.filter(
    (field) => !existing.has(field.id),
  );

  if (
    missing.length === 0 &&
    !needsLearnMoreUrl &&
    missingTranslations.length === 0 &&
    !needsOptionalPreview &&
    !needsOptionalUnit &&
    timeScalesToAllow.length === 0
  ) {
    return { changed: false };
  }

  const fields = contentType.fields.map((field) => {
    if (OPTIONAL_PANEL_LAYER_FIELDS.has(field.id)) {
      return { ...field, required: false };
    }
    if (field.id === "timeScale" && timeScalesToAllow.length > 0) {
      return withTimeScales(field, timeScalesToAllow);
    }
    return field;
  });
  for (const field of missing) {
    fields.push({
      ...field,
      type: "Object",
      localized: false,
      required: false,
      validations: [],
      disabled: false,
      omitted: false,
    });
  }
  if (needsLearnMoreUrl) fields.push(LEARN_MORE_URL_FIELD);
  for (const field of missingTranslations) {
    fields.push({
      ...field,
      localized: false,
      required: false,
      validations: [],
      disabled: false,
      omitted: false,
    });
  }

  const updated = await contentfulManagementFetch<ContentfulContentType>(
    "/content_types/panelLayer",
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/vnd.contentful.management.v1+json",
        "X-Contentful-Version": String(contentType.sys.version),
      },
      body: JSON.stringify({
        name: contentType.name,
        description: contentType.description,
        displayField: contentType.displayField ?? "id",
        fields,
      }),
    },
    "Atualização do content type panelLayer para o catálogo",
  );

  await contentfulManagementFetch(
    "/content_types/panelLayer/published",
    {
      method: "PUT",
      headers: {
        "X-Contentful-Version": String(updated.sys.version),
      },
    },
    "Publicação do content type panelLayer",
  );

  return { changed: true };
}
