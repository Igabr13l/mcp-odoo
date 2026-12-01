/**
 * Configuración de tarjetas (tickets) por proyecto Odoo.
 *
 * Los IDs de etapas, etiquetas y los hashes de `task_properties` son propios de
 * la instancia de Solúnika. Solo se usan para precargar valores y validar el
 * estándar de tarjetas; el resto de proyectos se resuelve en vivo contra Odoo.
 */

export interface CardProjectConfig {
  id: number;
  name: string;
  default_stage_id?: number;
  /** Etapa "to do - sprint", que exige sprint, asignado y horas. */
  sprint_stage_id?: number;
  tags: Readonly<Record<number, string>>;
  /** Etiquetas que permiten asumir Origen/Causa = "Nuevo" sin preguntar. */
  new_default_tag_ids: readonly number[];
  /** Propiedad Módulo: etiqueta -> hash del valor de selección. */
  modules?: Readonly<Record<string, string>>;
  /** Propiedad Categoría Milestone: etiqueta -> hash del valor de selección. */
  milestone_categories?: Readonly<Record<string, string>>;
  /** Propiedad Origen: etiqueta -> hash del valor de selección. */
  origins?: Readonly<Record<string, string>>;
  /** Propiedad Causa del bug: etiqueta -> hash del valor de selección. */
  bug_causes?: Readonly<Record<string, string>>;
  /** Propiedad Estado: valores aceptados tal cual se guardan. */
  states?: readonly string[];
  require_tag: boolean;
  require_properties: boolean;
}

/** Hashes del campo Properties (`task_properties`) en project.task. */
export const TASK_PROPERTY_NAMES = {
  sprint: "f579db17c900b385",
  module: "106715c8c6ef3e74",
  state: "f7079455eff0c02d",
  milestone_category: "0cb06c3325a7ee8e",
  estimation_priority: "bc54933d39059109",
  origin: "0eb1641ec6cd068f",
  bug_cause: "4d3145f9416a115f",
} as const;

const PRJ_HUBEET: CardProjectConfig = {
  id: 7,
  name: "prj_hubeet",
  default_stage_id: 51,
  sprint_stage_id: 182,
  tags: {
    29: "BUG",
    31: "Feature",
    4: "Change request",
    48: "Hubeet",
    9: "QA",
    3: "Sprint",
    32: "investigación",
    33: "definición",
    44: "desa",
  },
  new_default_tag_ids: [4, 31],
  modules: {
    copilot: "049c169cabe94427",
    support: "3343e6a982465084",
    platform: "4c889278a2202ac0",
    agent: "ce6078550088adb7",
    superadmin: "050369c764868bbd",
    mcp: "72742f81cb5628d6",
    "hubeet-kit": "73987eb8516d4a7d",
    partner: "7e9511f665a6f921",
    web: "3c07d7ccf07620ff",
    seguridad: "dae6651391987c8c",
    mejoras: "c1fa431dac655d37",
    devOps: "a5c8719fbbef4a40",
    satelites: "66c197f7f242cc91",
    widget: "ae5c5266edeab3b3",
    UX: "adb5d3c039dbabd9",
  },
  milestone_categories: {
    "Core & Agent Intelligence": "dd6f430a8914e248",
    "Channels & Copilot": "acbeb4121c132142",
    "Integrations & MCP": "92a5cbe6abf1ca89",
    "Knowledge & Memory": "b7ac283fb303909f",
    "Admin & Configuration": "c534a10ae65a4e87",
    "Reporting & Analytics": "2f68851e08521fe4",
    "Security & Hardening": "80c8863475994a54",
  },
  origins: {
    Cliente: "240eee646e73787c",
    "Solúnika PRD": "8c86b2084883a768",
    "Hubeet PRD": "9e575bd097074148",
    UAT: "145cd6a9671730f9",
    "DEV / Interno": "83a3ca517d718088",
    Nuevo: "7526043c43c2dc86",
  },
  bug_causes: {
    "Regresión por cambio": "e879b47d24c9f731",
    "Regresión por Deploy": "ab15ed337027edd1",
    "Configuración / Datos": "254735d21bee808f",
    Nuevo: "d67c3d10701269d7",
    Desconocido: "549b1d09095ad95f",
  },
  states: [
    "nuevo",
    "rejected",
    "reestimada",
    "aprobado_con_errores",
    "aprobado_pero_sin_test_en_prd",
    "obsoleto",
    "no_aplica",
    "no_se_puede_reproducir",
  ],
  require_tag: true,
  require_properties: true,
};

const CARD_PROJECT_CONFIGS: Readonly<Record<number, CardProjectConfig>> = {
  [PRJ_HUBEET.id]: PRJ_HUBEET,
};

export function getCardProjectConfig(
  projectId: number,
): CardProjectConfig | undefined {
  return CARD_PROJECT_CONFIGS[Number(projectId)];
}
