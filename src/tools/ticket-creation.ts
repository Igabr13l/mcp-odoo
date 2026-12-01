import type {
  ExecuteKwImplementation,
  GetAvailableFields,
  GetNameMap,
  GetUid,
  GetSelectionLabelMap,
  OdooArguments,
  OdooKeywordArguments,
  OdooRecord,
  ToolArguments,
} from "../contracts.js";
import {
  defineToolGroup,
  errorMessage,
  executeKw as execute,
  referenceId,
  referenceName,
} from "../contracts.js";
import {
  TASK_PROPERTY_NAMES,
  getCardProjectConfig,
} from "../odoo/card-config.js";
import type { CardProjectConfig } from "../odoo/card-config.js";
import { normalizeLimit, positiveInt } from "../utils/args.js";
import { formatList, hasValue, redactSecrets } from "../utils/format.js";
import { getProjectStages } from "./ticket-context.js";
import { resolveTaskStageId } from "./tasks.js";

const HTML_BLOCK_PATTERN =
  /<(p|h[1-6]|div|ul|ol|li|pre|blockquote|table|br|hr|section|article)\b/i;

const PRIORITY_BY_LABEL: Record<string, string> = {
  low: "0",
  medium: "1",
  high: "2",
  urgent: "3",
};

interface PropertyEntry {
  name: string;
  value: unknown;
}

interface ResolvedTicket {
  project_id: number;
  project: string;
  name: string;
  description: string;
  stage_id: number | null;
  stage: string | null;
  tag_ids: number[];
  tags: string[];
  priority: string | null;
  category: string | null;
  allocated_hours: number | null;
  assignee_user_ids: number[];
  milestone_id: number | null;
  parent_task_id: number | null;
  date_deadline: string | null;
  properties: PropertyEntry[];
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function normalizeDescription(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const redacted = redactSecrets(trimmed);
  if (HTML_BLOCK_PATTERN.test(redacted)) return redacted;
  return redacted
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replaceAll("\n", "<br/>")}</p>`)
    .join("");
}

function stringItems(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => String(item).trim())
    .filter((item) => item.length > 0);
}

function buildStructuredDescription({
  context,
  problem,
  scopeIn,
  scopeOut,
  acceptanceCriteria,
  references,
}: {
  context: string[];
  problem: string[];
  scopeIn: string;
  scopeOut: string;
  acceptanceCriteria: string[];
  references: string[];
}): string {
  if (
    context.length === 0 &&
    problem.length === 0 &&
    !scopeIn &&
    !scopeOut &&
    acceptanceCriteria.length === 0 &&
    references.length === 0
  ) {
    return "";
  }
  const lines = ['<div data-oe-version="2.0">'];
  if (context.length) {
    lines.push("<p><b>Contexto</b></p><ul>");
    for (const item of context) lines.push(`<li>${escapeHtml(item)}</li>`);
    lines.push("</ul>");
  }
  if (problem.length) {
    lines.push("<p><b>Problema</b></p><ul>");
    for (const item of problem) lines.push(`<li>${escapeHtml(item)}</li>`);
    lines.push("</ul>");
  }
  if (scopeIn || scopeOut) {
    lines.push("<p><b>Alcance</b></p><ul>");
    if (scopeIn) lines.push(`<li><b>Incluye:</b> ${escapeHtml(scopeIn)}</li>`);
    if (scopeOut) lines.push(`<li><b>Fuera de alcance:</b> ${escapeHtml(scopeOut)}</li>`);
    lines.push("</ul>");
  }
  if (acceptanceCriteria.length) {
    lines.push("<p><b>Criterios de aceptación</b></p><ol>");
    for (const item of acceptanceCriteria) lines.push(`<li>${escapeHtml(item)}</li>`);
    lines.push("</ol>");
  }
  if (references.length) {
    lines.push("<p><b>Referencias</b></p><ul>");
    for (const item of references) lines.push(`<li>${escapeHtml(item)}</li>`);
    lines.push("</ul>");
  }
  lines.push("</div>");
  return lines.join("\n");
}

function optionalPositiveInt(value: unknown, label: string): number | null {
  if (value === undefined || value === null) return null;
  return positiveInt(value, label);
}

function positiveNumber(value: unknown, label: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive number`);
  }
  return parsed;
}

function idList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .map((item) => Number(item))
        .filter((item) => Number.isInteger(item) && item > 0),
    ),
  ];
}

function normalizePriority(
  value: unknown,
  selection: Map<unknown, string>,
): string | null {
  if (value === undefined || value === null || value === "") return null;
  const raw = String(value).trim();
  if (/^[0-3]$/.test(raw)) return raw;
  const fromLabel = PRIORITY_BY_LABEL[raw.toLowerCase()];
  if (fromLabel) return fromLabel;
  for (const [key, label] of selection.entries()) {
    if (String(label).toLowerCase() === raw.toLowerCase()) return String(key);
  }
  throw new Error(
    `priority must be 0..3 (0=Low, 1=Medium, 2=High, 3=Urgent); received "${raw}"`,
  );
}

function selectionOptions(selection: Map<unknown, string>): string[] {
  return [...selection.entries()].map(
    ([value, label]) => `${String(value)} (${label})`,
  );
}

function normalizeCategory(
  value: unknown,
  selection: Map<unknown, string>,
): string | null {
  if (value === undefined || value === null || value === "") return null;
  const raw = String(value).trim();
  if (selection.size === 0) {
    throw new Error(
      "task_category is not available in this Odoo instance; omit category",
    );
  }
  if (selection.has(raw)) return raw;
  for (const [key, label] of selection.entries()) {
    if (String(label).toLowerCase() === raw.toLowerCase()) return String(key);
  }
  throw new Error(
    `category "${raw}" is not valid. Options: ${selectionOptions(selection).join(", ")}`,
  );
}

function resolvePropertyHash(
  map: Readonly<Record<string, string>> | undefined,
  value: unknown,
  label: string,
  options: string[],
): string | null {
  if (value === undefined || value === null || value === "") return null;
  const raw = String(value).trim();
  const hashes = map ? Object.values(map) : [];
  if (hashes.includes(raw)) return raw;
  if (map) {
    for (const [name, hash] of Object.entries(map)) {
      if (name.toLowerCase() === raw.toLowerCase()) return hash;
    }
  }
  throw new Error(
    `${label} "${raw}" is not valid. Options: ${options.join(", ")}`,
  );
}

function normalizeStates(
  value: unknown,
  states: readonly string[] | undefined,
): string[] {
  const items = stringItems(value);
  if (items.length === 0) return [];
  if (!states?.length) {
    throw new Error("estado property is not configured for this project");
  }
  for (const item of items) {
    if (!states.includes(item)) {
      throw new Error(
        `estado "${item}" is not valid. Options: ${states.join(", ")}`,
      );
    }
  }
  return items;
}

function parseRawProperties(value: unknown): PropertyEntry[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error("properties must be an array of {name, value}");
  }
  const entries: PropertyEntry[] = [];
  for (const item of value) {
    if (!hasValue(item) || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("properties must be an array of {name, value}");
    }
    const record = item as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (!name) throw new Error("each property requires a nonblank name");
    if (record.value === undefined) {
      throw new Error(`property "${name}" requires a value`);
    }
    entries.push({ name, value: record.value });
  }
  return entries;
}

function buildTaskProperties({
  args,
  config,
  tagIds,
}: {
  args: ToolArguments;
  config: CardProjectConfig | undefined;
  tagIds: number[];
}): PropertyEntry[] {
  const raw = parseRawProperties(args.properties);
  if (!config?.require_properties) {
    if (
      args.modulo !== undefined ||
      args.milestone_category !== undefined ||
      args.origen !== undefined ||
      args.causa_bug !== undefined ||
      args.estados !== undefined ||
      args.sprints !== undefined ||
      args.prioridad_estimacion !== undefined
    ) {
      throw new Error(
        "This project does not use structured task properties; use properties: [{name, value}] instead",
      );
    }
    return raw;
  }

  const options = (map: Readonly<Record<string, string>> | undefined) =>
    map ? Object.keys(map) : [];

  if (config.require_tag && tagIds.length === 0) {
    throw new Error(
      `A tag is required. Available tags: ${Object.entries(config.tags)
        .map(([id, name]) => `${id}=${name}`)
        .join(", ")}`,
    );
  }

  const newDefault = tagIds.some((id) =>
    config.new_default_tag_ids.includes(id),
  );

  const milestoneCategory = resolvePropertyHash(
    config.milestone_categories,
    args.milestone_category,
    "milestone_category",
    options(config.milestone_categories),
  );
  if (!milestoneCategory) {
    throw new Error(
      `milestone_category is required. Options: ${options(config.milestone_categories).join(", ")}`,
    );
  }

  const moduleHash = resolvePropertyHash(
    config.modules,
    args.modulo,
    "modulo",
    options(config.modules),
  );
  if (!moduleHash) {
    throw new Error(
      `modulo is required. Options: ${options(config.modules).join(", ")}`,
    );
  }

  const origin = resolvePropertyHash(
    config.origins,
    args.origen ?? (newDefault ? "Nuevo" : undefined),
    "origen",
    options(config.origins),
  );
  if (!origin) {
    throw new Error(
      `origen is required. Options: ${options(config.origins).join(", ")}`,
    );
  }

  const bugCause = resolvePropertyHash(
    config.bug_causes,
    args.causa_bug ?? (newDefault ? "Nuevo" : undefined),
    "causa_bug",
    options(config.bug_causes),
  );
  if (!bugCause) {
    throw new Error(
      `causa_bug is required. Options: ${options(config.bug_causes).join(", ")}`,
    );
  }

  const entries: PropertyEntry[] = [];
  if (args.sprints !== undefined) {
    const sprints = idList(args.sprints);
    if (sprints.length === 0) throw new Error("sprints must contain positive integers");
    entries.push({
      name: TASK_PROPERTY_NAMES.sprint,
      value: sprints.map((sprint) => String(sprint)),
    });
  }
  entries.push({ name: TASK_PROPERTY_NAMES.module, value: moduleHash });
  const states = normalizeStates(args.estados, config.states);
  if (states.length) {
    entries.push({ name: TASK_PROPERTY_NAMES.state, value: states });
  }
  entries.push({
    name: TASK_PROPERTY_NAMES.milestone_category,
    value: milestoneCategory,
  });
  if (args.prioridad_estimacion !== undefined) {
    const estimationPriority = Number(args.prioridad_estimacion);
    if (
      !Number.isInteger(estimationPriority) ||
      estimationPriority < 0 ||
      estimationPriority > 5
    ) {
      throw new Error("prioridad_estimacion must be an integer between 0 and 5");
    }
    entries.push({
      name: TASK_PROPERTY_NAMES.estimation_priority,
      value: estimationPriority,
    });
  }
  entries.push({ name: TASK_PROPERTY_NAMES.origin, value: origin });
  entries.push({ name: TASK_PROPERTY_NAMES.bug_cause, value: bugCause });

  const merged = new Map<string, PropertyEntry>();
  for (const entry of [...entries, ...raw]) merged.set(entry.name, entry);
  return [...merged.values()];
}

async function resolveTagIds({
  executeKw,
  args,
}: {
  executeKw: <T>(
    model: string,
    method: string,
    args?: OdooArguments,
    kwargs?: OdooKeywordArguments,
  ) => Promise<T>;
  args: ToolArguments;
}): Promise<number[]> {
  const ids = idList(args.tag_ids);
  const names = stringItems(args.tag_names);
  if (names.length === 0) return ids;

  const rows = await executeKw<OdooRecord[]>("project.tags", "search_read", [[]], {
    fields: ["id", "name"],
    limit: 500,
    order: "name",
  });
  const byName = new Map(
    (rows || [])
      .filter((row) => typeof row.name === "string")
      .map((row) => [String(row.name).trim().toLowerCase(), row.id]),
  );
  const missing: string[] = [];
  const resolved = new Set(ids);
  for (const name of names) {
    const id = byName.get(name.toLowerCase());
    if (id) {
      resolved.add(id);
      continue;
    }
    missing.push(name);
  }
  if (missing.length && args.create_missing_tags !== true) {
    const available = (rows || [])
      .map((row) => String(row.name || "").trim())
      .filter(Boolean)
      .sort((left, right) => left.localeCompare(right));
    throw new Error(
      `Unknown tag(s): ${missing.join(", ")}. Available tags: ${available.join(", ") || "none"}. ` +
        "Create them with tag_ids or set create_missing_tags: true",
    );
  }
  for (const name of missing) {
    const created = await executeKw<number>("project.tags", "create", [
      { name },
    ]);
    if (Number.isInteger(created) && created > 0) resolved.add(created);
  }
  return [...resolved];
}

function urlFromBase(base: string | null, taskId: number): string | null {
  if (!base) return null;
  return `${base.replace(/\/+$/, "")}/web#id=${taskId}&model=project.task`;
}

function formatResolvedTicket(ticket: ResolvedTicket): string {
  return [
    ticket.stage ? `Stage: ${ticket.stage} (${ticket.stage_id})` : "Stage: Odoo default",
    `Tags: ${ticket.tags.join(", ") || "none"}`,
    `Priority: ${ticket.priority ?? "Odoo default"}`,
    `Category: ${ticket.category ?? "Odoo default"}`,
    `Hours: ${ticket.allocated_hours ?? "not set"}`,
    `Assignees: ${ticket.assignee_user_ids.join(", ") || "none"}`,
    `Milestone: ${ticket.milestone_id ?? "none"}`,
    `Parent task: ${ticket.parent_task_id ?? "none"}`,
    `Deadline: ${ticket.date_deadline ?? "none"}`,
    `Properties: ${
      ticket.properties
        .map((entry) => `${entry.name}=${JSON.stringify(entry.value)}`)
        .join(", ") || "none"
    }`,
  ].join("\n");
}

export function createTicketCreationTools({
  executeKw: executeKwImplementation,
  getUid,
  getAvailableFields,
  getSelectionLabelMap,
  getNameMap,
  getSessionUrl,
}: {
  executeKw: ExecuteKwImplementation;
  getUid: GetUid;
  getAvailableFields: GetAvailableFields;
  getSelectionLabelMap: GetSelectionLabelMap;
  getNameMap: GetNameMap;
  getSessionUrl?: () => Promise<string | null>;
}) {
  const executeKw = <T = OdooRecord[]>(
    model: string,
    method: string,
    args: OdooArguments = [],
    kwargs: OdooKeywordArguments = {},
  ) => execute<T>(executeKwImplementation, model, method, args, kwargs);

  return defineToolGroup({
    definitions: [
      {
        name: "odoo_get_ticket_form_options",
        description:
          "List valid stages, tags, categories, priorities and project properties for creating a ticket",
        inputSchema: {
          type: "object",
          properties: {
            project_id: { type: "number", description: "Project ID" },
            include_users: {
              type: "boolean",
              description: "Include Odoo users for assignee selection (default false)",
            },
            user_query: {
              type: "string",
              description: "Optional user search text when include_users is true",
            },
            limit: {
              type: "number",
              description: "Maximum users to return (default 50, max 100)",
            },
          },
          required: ["project_id"],
        },
      },
      {
        name: "odoo_create_ticket",
        description:
          "Preview or create a project.task ticket with tags, stage, priority, hours, assignees and Hubeet task properties. Creates only with confirm: true",
        inputSchema: {
          type: "object",
          properties: {
            project_id: { type: "number", description: "Project ID" },
            name: { type: "string", description: "Ticket title" },
            description: {
              type: "string",
              description: "HTML or plain-text description; plain text is converted to paragraphs",
            },
            context: {
              type: "array",
              items: { type: "string" },
              description: "Contexto section items (used when description is omitted)",
            },
            problem: {
              type: "array",
              items: { type: "string" },
              description: "Problema section items (used when description is omitted)",
            },
            scope_in: { type: "string", description: "Alcance: incluye" },
            scope_out: { type: "string", description: "Alcance: fuera de alcance" },
            acceptance_criteria: {
              type: "array",
              items: { type: "string" },
              description: "Criterios de aceptación",
            },
            references: {
              type: "array",
              items: { type: "string" },
              description: "Referencias",
            },
            stage_id: { type: "number", description: "Exact stage ID" },
            stage_name: { type: "string", description: "Stage name (searched with ilike)" },
            tag_ids: {
              type: "array",
              items: { type: "number" },
              description: "Tag IDs",
            },
            tag_names: {
              type: "array",
              items: { type: "string" },
              description: "Tag names (case-insensitive)",
            },
            create_missing_tags: {
              type: "boolean",
              description: "Create unknown tag names instead of failing (default false)",
            },
            priority: {
              type: ["number", "string"],
              description: "0=Low, 1=Medium, 2=High, 3=Urgent",
            },
            category: {
              type: "string",
              description: "task_category value or label (development, support, ...)",
            },
            allocated_hours: { type: "number", description: "Estimated hours" },
            date_deadline: { type: "string", description: "Deadline (YYYY-MM-DD)" },
            assignee_user_ids: {
              type: "array",
              items: { type: "number" },
              description: "Assignee Odoo user IDs (applied after create)",
            },
            assign_to_me: {
              type: "boolean",
              description: "Assign the created ticket to the current user (default false)",
            },
            milestone_id: { type: "number", description: "Milestone ID of the project" },
            parent_task_id: { type: "number", description: "Parent task ID for subtasks" },
            sprints: {
              type: "array",
              items: { type: "number" },
              description: "Sprint numbers for the Sprint property",
            },
            modulo: {
              type: "string",
              description: "Módulo property (required for prj_hubeet)",
            },
            milestone_category: {
              type: "string",
              description: "Categoría Milestone property (required for prj_hubeet)",
            },
            origen: {
              type: "string",
              description: "Origen property (required for prj_hubeet)",
            },
            causa_bug: {
              type: "string",
              description: "Causa del bug property (required for prj_hubeet)",
            },
            estados: {
              type: "array",
              items: { type: "string" },
              description: "Estado property values",
            },
            prioridad_estimacion: {
              type: "number",
              description: "Prioridad para estimación property (0-5)",
            },
            properties: {
              type: "array",
              description: "Raw task_properties entries [{name, value}]",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  value: {},
                },
                required: ["name", "value"],
              },
            },
            initial_note: {
              type: "string",
              description: "Optional internal note posted after creation",
            },
            confirm: {
              type: "boolean",
              description: "Must be true to create the ticket; otherwise returns a preview",
            },
          },
          required: ["project_id", "name", "confirm"],
        },
      },
    ],
    handlers: {
      async odoo_get_ticket_form_options(args) {
        const projectId = positiveInt(args.project_id, "project_id");
        const projectRows = await executeKw<OdooRecord[]>(
          "project.project",
          "read",
          [[projectId], ["id", "name"]],
        );
        const project = projectRows?.[0];
        if (!project) throw new Error(`Project not found: ${projectId}`);

        const stages = await getProjectStages(executeKw, projectId);
        const tagRows = await executeKw<OdooRecord[]>(
          "project.tags",
          "search_read",
          [[]],
          { fields: ["id", "name"], limit: 500, order: "name" },
        );
        const tags = (tagRows || []).map((tag) => ({
          id: tag.id,
          name: String(tag.name || `#${tag.id}`),
        }));
        const categoryMap = await getSelectionLabelMap(
          "project.task",
          "task_category",
        );
        const priorityMap = await getSelectionLabelMap("project.task", "priority");
        const config = getCardProjectConfig(projectId);

        const users = args.include_users === true
          ? (
              await executeKw<[number, string][]>("res.users", "name_search", [
                typeof args.user_query === "string" ? args.user_query : "",
                [],
                "ilike",
                normalizeLimit(args.limit, { fallback: 50, maximum: 100 }),
              ])
            ).map(([id, name]) => ({ id, name }))
          : [];

        const options = {
          project: { id: project.id, name: project.name },
          stages,
          tags,
          categories: [...categoryMap.entries()].map(([value, label]) => ({
            value: String(value),
            label,
          })),
          priorities: [...priorityMap.entries()].map(([value, label]) => ({
            value: String(value),
            label,
          })),
          properties: config
            ? {
                default_stage_id: config.default_stage_id ?? null,
                require_tag: config.require_tag,
                require_properties: config.require_properties,
                new_default_tags: Object.entries(config.tags)
                  .filter(([id]) => config.new_default_tag_ids.includes(Number(id)))
                  .map(([id, name]) => ({ id: Number(id), name })),
                modules: Object.entries(config.modules || {}).map(
                  ([name, hash]) => ({ name, value_hash: hash }),
                ),
                milestone_categories: Object.entries(
                  config.milestone_categories || {},
                ).map(([name, hash]) => ({ name, value_hash: hash })),
                origins: Object.entries(config.origins || {}).map(
                  ([name, hash]) => ({ name, value_hash: hash }),
                ),
                bug_causes: Object.entries(config.bug_causes || {}).map(
                  ([name, hash]) => ({ name, value_hash: hash }),
                ),
                states: config.states || [],
              }
            : null,
          users,
        };

        const text = [
          `Project: [${project.id}] ${project.name}`,
          "",
          `Stages:\n${formatList(
            stages.map(
              (stage) =>
                `  [${stage.id}] ${stage.name} (sequence:${stage.sequence}, ${stage.applicability})`,
            ),
          )}`,
          "",
          `Tags:\n${formatList(tags.map((tag) => `  [${tag.id}] ${tag.name}`))}`,
          "",
          `Categories:\n${formatList(
            options.categories.map(
              (category) => `  ${category.value} (${category.label})`,
            ),
          )}`,
          "",
          `Priorities:\n${formatList(
            options.priorities.map(
              (priority) => `  ${priority.value} (${priority.label})`,
            ),
          )}`,
          ...(config
            ? [
                "",
                `Default stage: ${config.default_stage_id ?? "Odoo default"}`,
                `Required: ${config.require_tag ? "tag, " : ""}${
                  config.require_properties
                    ? "modulo, milestone_category, origen, causa_bug"
                    : "none beyond project_id and name"
                }`,
                "",
                `Modules:\n${formatList(
                  Object.keys(config.modules || {}).map((name) => `  ${name}`),
                )}`,
                "",
                `Milestone categories:\n${formatList(
                  Object.keys(config.milestone_categories || {}).map(
                    (name) => `  ${name}`,
                  ),
                )}`,
                "",
                `Origins:\n${formatList(
                  Object.keys(config.origins || {}).map((name) => `  ${name}`),
                )}`,
                "",
                `Bug causes:\n${formatList(
                  Object.keys(config.bug_causes || {}).map((name) => `  ${name}`),
                )}`,
              ]
            : []),
          ...(args.include_users === true
            ? [
                "",
                `Users:\n${formatList(
                  users.map((user) => `  [${user.id}] ${user.name}`),
                )}`,
              ]
            : []),
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: options,
        };
      },

      async odoo_create_ticket(args) {
        const projectId = positiveInt(args.project_id, "project_id");
        const name =
          typeof args.name === "string" ? args.name.trim() : "";
        if (!name) throw new Error("name must be a nonblank string");

        const projectRows = await executeKw<OdooRecord[]>(
          "project.project",
          "read",
          [[projectId], ["id", "name"]],
        );
        const project = projectRows?.[0];
        if (!project) throw new Error(`Project not found: ${projectId}`);
        const config = getCardProjectConfig(projectId);

        let stageId = optionalPositiveInt(args.stage_id, "stage_id");
        if (stageId === null && typeof args.stage_name === "string" && args.stage_name.trim()) {
          stageId = await resolveTaskStageId(executeKw, {
            projectId,
            stageName: args.stage_name.trim(),
          });
        }
        if (stageId === null && config?.default_stage_id) {
          stageId = config.default_stage_id;
        }

        const tagIds = await resolveTagIds({ executeKw, args });
        const tagsByName = new Map<number, string>();
        if (tagIds.length) {
          const tagRows = await executeKw<OdooRecord[]>(
            "project.tags",
            "read",
            [tagIds, ["id", "name"]],
          );
          for (const tag of tagRows || []) {
            tagsByName.set(tag.id, String(tag.name || `#${tag.id}`));
          }
          const missingTags = tagIds.filter((id) => !tagsByName.has(id));
          if (missingTags.length) {
            throw new Error(`Tag(s) not found: ${missingTags.join(", ")}`);
          }
        }

        let stageName: string | null = null;
        if (stageId !== null) {
          const stageRows = await executeKw<OdooRecord[]>(
            "project.task.type",
            "read",
            [[stageId], ["id", "name"]],
          );
          if (!stageRows?.length) throw new Error(`Stage not found: ${stageId}`);
          stageName = String(stageRows[0].name || `#${stageId}`);
        }

        const priorityMap = await getSelectionLabelMap("project.task", "priority");
        const categoryMap = await getSelectionLabelMap(
          "project.task",
          "task_category",
        );
        const priority = normalizePriority(args.priority, priorityMap);
        const category = normalizeCategory(args.category, categoryMap);

        let allocatedHours: number | null = null;
        if (args.allocated_hours !== undefined) {
          allocatedHours = positiveNumber(args.allocated_hours, "allocated_hours");
        }

        let deadline: string | null = null;
        if (args.date_deadline !== undefined) {
          const raw = String(args.date_deadline).trim();
          if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
            throw new Error("date_deadline must use YYYY-MM-DD");
          }
          deadline = raw;
        }

        const milestoneId = optionalPositiveInt(args.milestone_id, "milestone_id");
        if (milestoneId !== null) {
          const milestones = await executeKw<OdooRecord[]>(
            "project.milestone",
            "read",
            [[milestoneId], ["id", "name", "project_id"]],
          );
          const milestone = milestones?.[0];
          if (!milestone) throw new Error(`Milestone not found: ${milestoneId}`);
          if (referenceId(milestone.project_id) !== projectId) {
            throw new Error(
              `Milestone ${milestoneId} does not belong to project ${projectId}`,
            );
          }
        }

        const parentTaskId = optionalPositiveInt(
          args.parent_task_id,
          "parent_task_id",
        );
        if (parentTaskId !== null) {
          const parents = await executeKw<OdooRecord[]>(
            "project.task",
            "read",
            [[parentTaskId], ["id", "project_id"]],
          );
          const parent = parents?.[0];
          if (!parent) throw new Error(`Parent task not found: ${parentTaskId}`);
          if (referenceId(parent.project_id) !== projectId) {
            throw new Error(
              `Parent task ${parentTaskId} does not belong to project ${projectId}`,
            );
          }
        }

        const descriptionSource =
          typeof args.description === "string" ? args.description : "";
        const description = descriptionSource.trim()
          ? normalizeDescription(descriptionSource)
          : buildStructuredDescription({
              context: stringItems(args.context),
              problem: stringItems(args.problem),
              scopeIn: typeof args.scope_in === "string" ? args.scope_in.trim() : "",
              scopeOut:
                typeof args.scope_out === "string" ? args.scope_out.trim() : "",
              acceptanceCriteria: stringItems(args.acceptance_criteria),
              references: stringItems(args.references),
            });

        const properties = buildTaskProperties({ args, config, tagIds });

        const assignees = new Set(idList(args.assignee_user_ids));
        if (args.assign_to_me === true) {
          const uid = getUid();
          if (uid) assignees.add(uid);
        }
        const assigneeIds = [...assignees];
        if (assigneeIds.length) {
          const users = await executeKw<OdooRecord[]>("res.users", "read", [
            assigneeIds,
            ["id", "name"],
          ]);
          const foundUsers = new Set((users || []).map((user) => user.id));
          const missingUsers = assigneeIds.filter((id) => !foundUsers.has(id));
          if (missingUsers.length) {
            throw new Error(
              `Assignee user(s) not found: ${missingUsers.join(", ")}`,
            );
          }
        }

        if (config?.sprint_stage_id && stageId === config.sprint_stage_id) {
          const missing = [
            idList(args.sprints).length ? null : "sprints",
            assigneeIds.length ? null : "assignee_user_ids or assign_to_me",
            allocatedHours === null ? "allocated_hours" : null,
          ].filter(Boolean);
          if (missing.length) {
            throw new Error(
              `Stage "to do - sprint" requires: ${missing.join(", ")}`,
            );
          }
        }

        const requestedFields = [
          "priority",
          "task_category",
          "allocated_hours",
          "date_deadline",
          "milestone_id",
          "parent_id",
          "task_properties",
          "tag_ids",
          "description",
          "stage_id",
        ];        const availableFields = await getAvailableFields(
          "project.task",
          requestedFields,
        );
        const ensureField = (field: string, label: string) => {
          if (!availableFields.includes(field)) {
            throw new Error(`${label} (${field}) is not available in this Odoo instance`);
          }
        };
        if (priority !== null) ensureField("priority", "priority");
        if (category !== null) ensureField("task_category", "category");
        if (allocatedHours !== null) ensureField("allocated_hours", "allocated_hours");
        if (deadline !== null) ensureField("date_deadline", "date_deadline");
        if (milestoneId !== null) ensureField("milestone_id", "milestone_id");
        if (parentTaskId !== null) ensureField("parent_id", "parent_task_id");
        if (properties.length) ensureField("task_properties", "properties");

        const warnings: string[] = [];
        if (allocatedHours === null) warnings.push("No allocated_hours provided");
        if (assigneeIds.length === 0) warnings.push("Ticket will be created unassigned");
        if (stageId === null) warnings.push("Stage left to the Odoo default");

        const resolved: ResolvedTicket = {
          project_id: projectId,
          project: String(project.name || `#${projectId}`),
          name,
          description,
          stage_id: stageId,
          stage: stageName,
          tag_ids: tagIds,
          tags: tagIds.map((id) => tagsByName.get(id) || `#${id}`),
          priority,
          category,
          allocated_hours: allocatedHours,
          assignee_user_ids: assigneeIds,
          milestone_id: milestoneId,
          parent_task_id: parentTaskId,
          date_deadline: deadline,
          properties,
        };

        if (args.confirm !== true) {
          return {
            content: [
              {
                type: "text",
                text: [
                  `Preview ticket for project [${projectId}] ${resolved.project}`,
                  `Title: ${name}`,
                  formatResolvedTicket(resolved),
                  `Description: ${description ? "ready" : "empty"}`,
                  ...(warnings.length ? ["", `Warnings:\n- ${warnings.join("\n- ")}`] : []),
                  "",
                  "Not created yet. Repeat with confirm: true to create it.",
                ].join("\n"),
              },
            ],
            structuredContent: {
              status: "preview",
              task: resolved,
              warnings,
            },
          };
        }

        const values: Record<string, unknown> = {
          name,
          project_id: projectId,
          // La validación de timesheet (EVT-20261105-001) corre en create y exige
          // horas del asignado. Se crea sin asignados y se asignan en un write.
          user_ids: [[5, 0, 0]],
        };
        if (description) values.description = description;
        if (stageId !== null) values.stage_id = stageId;
        if (tagIds.length) values.tag_ids = [[6, 0, tagIds]];
        if (priority !== null) values.priority = priority;
        if (category !== null) values.task_category = category;
        if (allocatedHours !== null) values.allocated_hours = allocatedHours;
        if (deadline !== null) values.date_deadline = deadline;
        if (milestoneId !== null) values.milestone_id = milestoneId;
        if (parentTaskId !== null) values.parent_id = parentTaskId;
        if (properties.length) values.task_properties = properties;

        const taskId = await executeKw<number>("project.task", "create", [values]);
        if (!Number.isInteger(taskId) || taskId <= 0) {
          throw new Error("Odoo did not return a task id");
        }

        if (assigneeIds.length) {
          try {
            const assigned = await executeKw<boolean>("project.task", "write", [
              [taskId],
              { user_ids: [[6, 0, assigneeIds]] },
            ]);
            if (!assigned) {
              warnings.push("Ticket created but assignee assignment failed");
            }
          } catch (error) {
            warnings.push(
              `Ticket created but assignee assignment failed: ${errorMessage(error)}`,
            );
          }
        }

        if (typeof args.initial_note === "string" && args.initial_note.trim()) {
          try {
            await executeKw<number>("project.task", "message_post", [[taskId]], {
              body: redactSecrets(args.initial_note.trim()),
              subtype_xmlid: "mail.mt_note",
              message_type: "comment",
            });
          } catch {
            warnings.push("Ticket created but the initial note could not be posted");
          }
        }

        let verifiedStage: string | null = resolved.stage;
        let verifiedAssignees: string[] = assigneeIds.map((id) => `#${id}`);
        let verifiedTags: string[] = resolved.tags;
        try {
          const rows = await executeKw<OdooRecord[]>("project.task", "read", [
            [taskId],
            ["id", "name", "project_id", "stage_id", "user_ids", "tag_ids"],
          ]);
          const task = rows?.[0];
          if (task) {
            verifiedStage = referenceName(task.stage_id) || verifiedStage;
            const assigneeNames = await getNameMap("res.users", task.user_ids || []);
            verifiedAssignees = (task.user_ids || []).map(
              (id) => assigneeNames.get(id) || `#${id}`,
            );
            if ((task.tag_ids || []).length) {
              const tagRows = await executeKw<OdooRecord[]>(
                "project.tags",
                "read",
                [task.tag_ids, ["id", "name"]],
              );
              verifiedTags = (tagRows || []).map((tag) =>
                String(tag.name || `#${tag.id}`),
              );
            }
          }
        } catch {
          warnings.push("Ticket created but the read-back verification failed");
        }

        let sessionUrl: string | null = null;
        if (getSessionUrl) {
          try {
            sessionUrl = await getSessionUrl();
          } catch {
            sessionUrl = null;
          }
        }
        const url = urlFromBase(sessionUrl, taskId);

        const text = [
          `Ticket created: #${taskId} ${name}`,
          `Project: [${projectId}] ${resolved.project}`,
          `Stage: ${verifiedStage || "Odoo default"}`,
          `Assignees: ${verifiedAssignees.join(", ") || "none"}`,
          `Tags: ${verifiedTags.join(", ") || "none"}`,
          `Priority: ${priority ?? "Odoo default"}`,
          `Category: ${category ?? "Odoo default"}`,
          `Hours: ${allocatedHours ?? "not set"}`,
          ...(url ? [`URL: ${url}`] : []),
          ...(warnings.length ? ["", `Warnings:\n- ${warnings.join("\n- ")}`] : []),
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            status: "created",
            task_id: taskId,
            url,
            project_id: projectId,
            stage: verifiedStage,
            assignee_user_ids: assigneeIds,
            tag_ids: tagIds,
            tags: verifiedTags,
            warnings,
          },
        };
      },
    },
  });
}
