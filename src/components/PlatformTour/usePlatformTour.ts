"use client";

import { useCallback, useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import {
  driver,
  type Config,
  type Driver,
  type DriveStep,
  type PopoverDOM,
} from "driver.js";
import { isPhoneViewport } from "@/components/PlatformMap/platformMapView";
import { afterPlatformIntro } from "@/components/PlatformIntro/platformIntroState";
import {
  isCookieNoticeOpen,
  subscribeCookieNotice,
} from "@/lib/analytics-consent";
import "driver.js/dist/driver.css";
import "./platformTour.css";

/**
 * Guardado no navegador, não na conta: é o bastante para o tutorial não voltar
 * a cada visita, sem criar uma preferência por usuário no servidor. Trocar o
 * sufixo faz todo mundo ver de novo — útil se o tutorial mudar bastante.
 */
export const PLATFORM_TOUR_SEEN_KEY = "sedes.platformTour.v1.seen";

export type PlatformTourSection = "monitoring" | "analysis" | "communication";

const seenKey = (section: PlatformTourSection) =>
  section === "monitoring"
    ? PLATFORM_TOUR_SEEN_KEY
    : `sedes.platformTour.${section}.v1.seen`;

/** Espera a página assentar antes de escurecer a tela de quem acabou de chegar. */
const AUTO_START_DELAY_MS = 800;
/** O painel lateral e os acordeões da listagem animam em 300 ms. */
const LAYOUT_TRANSITION_MS = 350;
/** Os controles do mapa montam depois do mapa; o passo espera por eles. */
const WAIT_FOR_ELEMENT_MS = 3000;

export function hasSeenPlatformTour(
  section: PlatformTourSection = "monitoring",
) {
  try {
    return window.localStorage.getItem(seenKey(section)) === "1";
  } catch {
    // Sem acesso ao armazenamento não há como lembrar que já viu: melhor não
    // abrir sozinho do que abrir em toda visita. O botão continua funcionando.
    return true;
  }
}

function markPlatformTourSeen(section: PlatformTourSection) {
  try {
    window.localStorage.setItem(seenKey(section), "1");
  } catch {
    // Ver de novo na próxima visita é o pior que acontece.
  }
}

/**
 * As categorias da listagem começam fechadas, e o cartão que o tutorial aponta
 * fica escondido dentro delas. Abre, de fora para dentro, cada acordeão fechado
 * (o conteúdo fechado é `inert`) que está no caminho do primeiro cartão.
 *
 * @returns se algum acordeão precisou abrir, para quem chama esperar a animação.
 */
export function revealFirstLayerCard() {
  const card = document.querySelector('[data-tour="layer-card"]');
  const closedTogglers: HTMLElement[] = [];
  let region = card?.closest<HTMLElement>("[inert]");

  while (region) {
    const regionId = region.id;
    const toggler = Array.from(
      document.querySelectorAll<HTMLElement>("[aria-controls]"),
    ).find((element) => element.getAttribute("aria-controls") === regionId);
    if (toggler) closedTogglers.unshift(toggler);
    region = region.parentElement?.closest<HTMLElement>("[inert]");
  }

  closedTogglers.forEach((toggler) => toggler.click());
  return closedTogglers.length > 0;
}

type Translate = ReturnType<typeof useTranslations<"PlatformTour">>;
type TranslateRail = ReturnType<typeof useTranslations<"PlatformSideRail">>;
type TranslateInfo = ReturnType<typeof useTranslations<"InfoModal">>;
type HookOptions = Parameters<NonNullable<Config["onPopoverRender"]>>[1];

/**
 * Troca o "3/7" do rodapé por uma fileira de pontos, com o passo atual
 * alongado. O texto continua lá, escondido da vista, para leitores de tela.
 */
function renderProgressDots(dom: PopoverDOM, { config, index }: HookOptions) {
  const total = config.steps?.length ?? 0;
  if (index === undefined || total === 0) return;

  const label = document.createElement("span");
  label.className = "sedes-tour-sr-only";
  label.textContent = dom.progress.textContent;

  const dots = document.createElement("span");
  dots.className = "sedes-tour-dots";
  dots.setAttribute("aria-hidden", "true");
  for (let step = 0; step < total; step++) {
    const dot = document.createElement("span");
    dot.className = "sedes-tour-dot";
    if (step < index) dot.classList.add("sedes-tour-dot-done");
    if (step === index) dot.classList.add("sedes-tour-dot-current");
    dots.append(dot);
  }

  dom.progress.replaceChildren(label, dots);
}

/**
 * Arruma o balão a cada passo. O rodapé do balão é uma tag `<footer>` fora do
 * `<main>`, e por isso contava como um segundo rodapé da página: o atalho
 * "Ir para o rodapé" e os leitores de tela ficavam com dois para escolher.
 */
function renderPopover(dom: PopoverDOM, options: HookOptions) {
  dom.footer.setAttribute("role", "none");
  renderProgressDots(dom, options);
}

/**
 * O passo de boas-vindas não aponta para nada: o driver.js centraliza o balão
 * num `div` vazio e marca esse `div` como "abre um diálogo", atributos que um
 * `div` sem papel não pode ter. Ninguém chega nele pelo teclado, mas a marcação
 * fica inválida. Roda depois do destaque, quando os atributos já foram postos.
 */
function clearDummyElementAria(element: Element | undefined) {
  if (element) return;
  const dummy = document.getElementById("driver-dummy-element");
  dummy?.removeAttribute("aria-haspopup");
  dummy?.removeAttribute("aria-expanded");
  dummy?.removeAttribute("aria-controls");
}

/** Passos que apontam para controles por cima do mapa. */
const MAP_CONTROL_STEP_ELEMENTS = [
  '[data-tour="map-settings"]',
  '[data-tour="reference-overlays"]',
];

/** As três áreas da trilha lateral, com os mesmos ícones que ela usa. */
const PLATFORM_SECTIONS = [
  { id: "monitoring", icon: "eye" },
  { id: "communication", icon: "chat-bubble" },
  { id: "analysis", icon: "target" },
] as const;

/**
 * Lista as áreas uma por linha, com ícone, nome e explicação, no lugar do
 * parágrafo único do passo — que emendava as três explicações em sequência.
 */
function renderSectionList(
  dom: PopoverDOM,
  sections: { icon: string; name: string; description: string }[],
) {
  const list = document.createElement("ul");
  list.className = "sedes-tour-sections";

  for (const section of sections) {
    const item = document.createElement("li");

    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("class", "sedes-tour-section-icon");
    icon.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `/sprite.svg#${section.icon}`);
    icon.append(use);

    const name = document.createElement("strong");
    name.textContent = section.name;
    const description = document.createElement("span");
    description.textContent = section.description;
    const text = document.createElement("span");
    text.append(name, description);

    item.append(icon, text);
    list.append(item);
  }

  dom.description.replaceChildren(list);
  dom.description.style.display = "block";
}

/**
 * Abaixo do texto do passo do "i", abre uma prévia do que o botão mostra, com
 * os dados do primeiro item da lista. É uma cópia, e não o "i" de verdade: no
 * Monitoramento ele abre um diálogo que prenderia o Tab longe do balão, e na
 * Priorização a dica depende do mouse, que o tutorial bloqueia.
 *
 * Sem `tInfo`, o exemplo é o da dica dos indicadores: só nome e descrição.
 */
function renderInfoExample(
  dom: PopoverDOM,
  element: string,
  tInfo?: TranslateInfo,
) {
  const button = document.querySelector<HTMLElement>(element);
  const { tourTitle, tourDescription, tourPeriod, tourTimeScale } =
    button?.dataset ?? {};
  if (!tourTitle || !tourDescription) return;

  const example = document.createElement("div");
  example.className = "sedes-tour-info-example";

  const title = document.createElement("strong");
  title.textContent = tourTitle;
  const description = document.createElement("p");
  description.textContent = tourDescription;
  example.append(title);
  if (tInfo) {
    const overview = document.createElement("span");
    overview.className = "sedes-tour-info-label";
    overview.textContent = tInfo("overview");
    example.append(overview);
  }
  example.append(description);

  const rows = (
    tInfo
      ? [
          [tInfo("period"), tourPeriod],
          [tInfo("timeScale"), tourTimeScale],
        ]
      : []
  ).filter((row): row is [string, string] => Boolean(row[1]));
  if (rows.length > 0) {
    const details = document.createElement("dl");
    for (const [label, value] of rows) {
      const term = document.createElement("dt");
      term.textContent = label;
      const detail = document.createElement("dd");
      detail.textContent = value;
      details.append(term, detail);
    }
    example.append(details);
  }

  dom.description.after(example);
}

/**
 * No celular, para quem tem itens de administração, o botão "Tutorial" mora
 * dentro do "Mais" e fica escondido na barra. O último passo apontava para ele
 * e o balão abria no canto da tela, sem alvo.
 */
function isReplayInsideMore() {
  const replay = document.querySelector('[data-tour="platform-tour-replay"]');
  return (
    replay !== null &&
    replay.getClientRects().length === 0 &&
    document.querySelector('[data-tour="platform-more"]') !== null
  );
}

function buildSteps(
  t: Translate,
  tRail: TranslateRail,
  tInfo: TranslateInfo,
  section: PlatformTourSection,
  replayInMore: boolean,
): DriveStep[] {
  const popover = (key: string) => ({
    title: t(`steps.${key}.title`),
    description: t(`steps.${key}.description`),
  });

  const formStep = (element: string, key: string): DriveStep => ({
    element: `[data-tour="${element}"]`,
    popover: { ...popover(key), side: "right", align: "start" },
  });

  const infoStep = (
    element: string,
    key: string,
    withInfoTable: boolean,
  ): DriveStep => ({
    element: `[data-tour="${element}"]`,
    popover: {
      ...popover(key),
      side: "right",
      align: "start",
      onPopoverRender: (dom, options) => {
        renderPopover(dom, options);
        renderInfoExample(
          dom,
          `[data-tour="${element}"]`,
          withInfoTable ? tInfo : undefined,
        );
      },
    },
  });

  const replayStep: DriveStep = replayInMore
    ? {
        element: '[data-tour="platform-more"]',
        popover: { ...popover("replayInMore"), side: "top", align: "end" },
      }
    : {
        element: '[data-tour="platform-tour-replay"]',
        popover: { ...popover("replay"), side: "right", align: "end" },
      };

  if (section === "analysis") {
    return [
      { popover: popover("analysis.intro") },
      formStep("analysis-criteria", "analysis.criteria"),
      infoStep("criterion-info", "analysis.criterionInfo", false),
      formStep("analysis-area", "analysis.area"),
      formStep("analysis-level", "analysis.level"),
      formStep("analysis-submit", "analysis.submit"),
      replayStep,
    ];
  }

  if (section === "communication") {
    return [
      { popover: popover("communication.intro") },
      formStep("report-area", "communication.area"),
      formStep("report-layers", "communication.layers"),
      formStep("report-submit", "communication.submit"),
      replayStep,
    ];
  }

  return [
    {
      popover: {
        ...popover("welcome"),
        nextBtnText: t("start"),
        showButtons: ["next", "close"],
        onPopoverRender: (dom, options) => {
          // O onPopoverRender do passo substitui o da configuração geral.
          renderPopover(dom, options);

          const logo = document.createElement("img");
          logo.src = "/green-sedes-logo.svg";
          logo.alt = "SEDES";
          logo.width = 95;
          logo.height = 32;
          logo.className = "sedes-tour-logo";
          dom.title.before(logo);
        },
      },
    },
    {
      element: '[data-tour="platform-sections"]',
      popover: {
        title: t("steps.sections.title"),
        side: "right",
        align: "start",
        onPopoverRender: (dom, options) => {
          renderPopover(dom, options);
          renderSectionList(
            dom,
            PLATFORM_SECTIONS.map(({ id, icon }) => ({
              icon,
              name: tRail(id),
              description: t(`steps.sections.items.${id}`),
            })),
          );
        },
      },
    },
    {
      element: '[data-tour="spatial-scope"]',
      popover: {
        ...popover("spatialScope"),
        side: "right",
        align: "start",
        onNextClick: (_element, _step, { driver: tour }) => {
          const opened = revealFirstLayerCard();
          window.setTimeout(
            () => tour.moveNext(),
            opened ? LAYOUT_TRANSITION_MS : 0,
          );
        },
      },
    },
    {
      element: '[data-tour="layer-card"]',
      popover: { ...popover("layerCard"), side: "right", align: "start" },
    },
    infoStep("layer-info", "layerInfo", true),
    {
      element: '[data-tour="map-settings"]',
      popover: { ...popover("mapSettings"), side: "left", align: "start" },
    },
    {
      element: '[data-tour="reference-overlays"]',
      popover: { ...popover("territories"), side: "left", align: "end" },
    },
    replayStep,
  ];
}

interface UsePlatformTourOptions {
  section: PlatformTourSection;
  /** Abre sozinho na primeira visita. */
  autoStart: boolean;
  showSection: (section: PlatformTourSection) => void;
}

/**
 * O passo a passo de cada seção da plataforma: abre sozinho na primeira visita
 * à seção e pode ser revisto pelo botão "Tutorial" da trilha lateral.
 *
 * @example
 * const replayTour = usePlatformTour({ section, autoStart, showSection });
 * <PlatformSideRail onReplayTour={replayTour} />
 */
export function usePlatformTour({
  section,
  autoStart,
  showSection,
}: UsePlatformTourOptions) {
  const t = useTranslations("PlatformTour");
  const tRail = useTranslations("PlatformSideRail");
  const tInfo = useTranslations("InfoModal");
  const tourRef = useRef<Driver | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  /** A seção cujo tutorial está esperando o aviso de cookies sair da tela. */
  const waitingForCookieNoticeRef = useRef<PlatformTourSection | null>(null);

  const startTour = useCallback(
    (tourSection: PlatformTourSection, delayMs: number) => {
      window.clearTimeout(timerRef.current);
      tourRef.current?.destroy();
      waitingForCookieNoticeRef.current = null;

      timerRef.current = window.setTimeout(() => {
        // O escurecimento e o balão do tutorial ficam por cima de tudo e
        // cobririam o aviso de cookies. Um de cada vez: o tutorial abre logo
        // depois da escolha, e só então conta como visto.
        if (isCookieNoticeOpen()) {
          waitingForCookieNoticeRef.current = tourSection;
          return;
        }

        // Marca ao abrir, não ao concluir: quem recarrega no meio do tutorial
        // não é surpreendido por ele de novo, e o botão continua lá.
        markPlatformTourSeen(tourSection);

        // No celular o painel cobre o mapa: os passos dos controles do mapa
        // apontariam para algo escondido atrás dele, então ficam de fora.
        const isPhone = isPhoneViewport();
        const steps = buildSteps(
          t,
          tRail,
          tInfo,
          tourSection,
          isPhone && isReplayInsideMore(),
        ).filter(
          (step) =>
            !isPhone ||
            typeof step.element !== "string" ||
            !MAP_CONTROL_STEP_ELEMENTS.includes(step.element),
        );

        const tour = driver({
          steps,
          showProgress: true,
          progressText: "{{current}}/{{total}}",
          nextBtnText: t("next"),
          prevBtnText: t("previous"),
          doneBtnText: t("done"),
          closeBtnLabel: t("close"),
          popoverClass: "sedes-tour",
          onPopoverRender: renderPopover,
          onHighlighted: clearDummyElementAria,
          // Um clique sem querer fora do balão não deve encerrar o tutorial;
          // para sair há o "×" e o Esc.
          overlayClickBehavior: "none",
          // Ligar uma camada no meio do tutorial dispararia o carregamento do
          // Earth Engine por trás do balão.
          disableActiveInteraction: true,
          waitForElement: WAIT_FOR_ELEMENT_MS,
          // Escurece com o verde-oliva mais fundo da marca, não com preto.
          overlayColor: "#21240F",
          overlayOpacity: 0.6,
          // O destaque ganha folga em volta do elemento, e o balão fica a 16 px
          // dele: a seta cabe no vão sem encostar em nenhum dos dois.
          stagePadding: 8,
          stageRadius: 12,
          popoverOffset: 16,
        });
        tourRef.current = tour;
        tour.drive();
      }, delayMs);
    },
    [t, tRail, tInfo],
  );

  const startTourRef = useRef(startTour);
  useEffect(() => {
    startTourRef.current = startTour;
  }, [startTour]);

  useEffect(() => {
    if (!autoStart || hasSeenPlatformTour(section)) return;

    // Quem chega pela primeira vez vê a abertura antes: o tutorial espera ela
    // sair da frente para escurecer a tela.
    const stopWaiting = afterPlatformIntro(() =>
      startTourRef.current(section, AUTO_START_DELAY_MS),
    );
    return () => {
      stopWaiting();
      window.clearTimeout(timerRef.current);
      waitingForCookieNoticeRef.current = null;
    };
  }, [autoStart, section]);

  useEffect(
    () =>
      subscribeCookieNotice(() => {
        const waiting = waitingForCookieNoticeRef.current;
        if (!waiting || isCookieNoticeOpen()) return;
        startTourRef.current(waiting, AUTO_START_DELAY_MS);
      }),
    [],
  );

  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current);
      tourRef.current?.destroy();
    },
    [],
  );

  return useCallback(() => {
    showSection(section);
    startTour(section, LAYOUT_TRANSITION_MS);
  }, [section, showSection, startTour]);
}
