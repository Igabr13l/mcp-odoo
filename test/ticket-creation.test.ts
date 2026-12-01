import assert from "node:assert/strict";
import test from "node:test";
import type {
  OdooArguments,
  OdooKeywordArguments,
} from "../src/contracts.js";
import { createTicketCreationTools } from "../src/tools/ticket-creation.js";
import { required, structuredContent } from "./helpers.js";

interface OdooCall {
  model: string;
  method: string;
  args: OdooArguments;
  kwargs: OdooKeywordArguments;
}

type Route = (args: OdooArguments, kwargs: OdooKeywordArguments) => unknown;
type Routes = Record<string, Route>;
type CreationDependencies = Parameters<typeof createTicketCreationTools>[0];

interface MakeToolsOptions {
  routes?: Routes;
  deps?: Partial<Omit<CreationDependencies, "executeKw">>;
}

const SELECTIONS: Record<string, Map<unknown, string>> = {
  priority: new Map([
    ["0", "Low"],
    ["1", "Medium"],
    ["2", "High"],
    ["3", "Urgent"],
  ]),
  task_category: new Map([
    ["development", "Development"],
    ["support", "Support"],
  ]),
};

function makeTools({ routes = {}, deps = {} }: MakeToolsOptions = {}) {
  const calls: OdooCall[] = [];
  const executeKw: CreationDependencies["executeKw"] = async (
    model,
    method,
    args = [],
    kwargs = {},
  ) => {
    calls.push({ model, method, args, kwargs });
    const handler = routes[`${model}:${method}`];
    if (handler) return handler(args, kwargs);
    throw new Error(`Unexpected executeKw call: ${model}.${method}`);
  };
  const tools = createTicketCreationTools({
    executeKw,
    getUid: () => 16,
    getAvailableFields: async (_model, fields) => fields,
    getSelectionLabelMap: async (_model, field) =>
      SELECTIONS[field] || new Map(),
    getNameMap: async (model, ids) =>
      model === "res.users" ? new Map(ids.map((id) => [id, "Ivan Achocalla"])) : new Map(),
    getSessionUrl: async () => "https://odoo.solunion.test",
    ...deps,
  });
  return { tools, calls };
}

function baseRoutes(overrides: Routes = {}): Routes {
  return {
    "project.project:read": () => [{ id: 7, name: "prj_hubeet" }],
    "project.tags:search_read": () => [
      { id: 29, name: "BUG" },
      { id: 31, name: "Feature" },
      { id: 4, name: "Change request" },
    ],
    "project.tags:read": (args) =>
      (args[0] as number[]).map((id) => ({
        id,
        name:
          { 29: "BUG", 31: "Feature", 4: "Change request" }[id] || `tag-${id}`,
      })),
    "project.task.type:read": () => [{ id: 51, name: "Inbox (Hubeet)" }],
    "project.task.type:search_read": () => [
      { id: 51, name: "Inbox (Hubeet)", project_ids: [7] },
    ],
    "project.task:create": () => 555,
    "project.task:write": () => true,
    "project.task:message_post": () => 1,
    "project.task:read": () => [
      {
        id: 555,
        name: "Ticket",
        project_id: [7, "prj_hubeet"],
        stage_id: [51, "Inbox (Hubeet)"],
        user_ids: [16],
        tag_ids: [29],
      },
    ],
    "res.users:read": () => [{ id: 16, name: "Ivan Achocalla" }],
    ...overrides,
  };
}

const HUBEET_PROPERTIES = {
  tag_ids: [29],
  modulo: "support",
  milestone_category: "Security & Hardening",
  origen: "DEV / Interno",
  causa_bug: "Nuevo",
};

test("definitions expose the ticket creation tools", () => {
  const { tools } = makeTools();
  const names = tools.definitions.map((definition) => definition.name);
  assert.deepEqual(names, [
    "odoo_get_ticket_form_options",
    "odoo_create_ticket",
  ]);
  const create = required(
    tools.definitions.find((definition) => definition.name === "odoo_create_ticket"),
  );
  assert.deepEqual(create.inputSchema.required, [
    "project_id",
    "name",
    "confirm",
  ]);
  assert.match(String(create.description), /confirm: true/);
});

test("odoo_get_ticket_form_options lists live options and Hubeet property maps", async () => {
  const { tools } = makeTools({
    routes: baseRoutes({
      "project.tags:search_read": () => [{ id: 29, name: "BUG" }],
      "project.task.type:search_read": () => [
        { id: 51, name: "Inbox (Hubeet)", sequence: 1, fold: false, project_ids: [7] },
        { id: 363, name: "Backlog", sequence: 2, fold: false, project_ids: [] },
      ],
    }),
  });

  const result = await tools.handlers.odoo_get_ticket_form_options({
    project_id: 7,
  });
  const content = structuredContent<{
    stages: { id: number; applicability: string }[];
    tags: { id: number; name: string }[];
    categories: { value: string }[];
    properties: {
      default_stage_id: number;
      modules: { name: string; value_hash: string }[];
      origins: { name: string }[];
    };
  }>(result);

  assert.equal(content.stages.length, 2);
  assert.equal(content.stages[0].applicability, "project-specific");
  assert.equal(content.tags[0].name, "BUG");
  assert.deepEqual(
    content.categories.map((category) => category.value),
    ["development", "support"],
  );
  assert.equal(content.properties.default_stage_id, 51);
  assert.ok(
    content.properties.modules.some(
      (module) => module.name === "support" && module.value_hash === "3343e6a982465084",
    ),
  );
  assert.ok(content.properties.origins.some((origin) => origin.name === "UAT"));
  assert.match(
    result.content[0].type === "text" ? result.content[0].text : "",
    /Stages:/,
  );
});

test("odoo_create_ticket previews without writing", async () => {
  const { tools, calls } = makeTools({ routes: baseRoutes() });

  const result = await tools.handlers.odoo_create_ticket({
    project_id: 7,
    name: "Corregir X",
    ...HUBEET_PROPERTIES,
    allocated_hours: 3,
    assignee_user_ids: [16],
    confirm: false,
  });
  const content = structuredContent<{ status: string; task: { stage_id: number } }>(
    result,
  );

  assert.equal(content.status, "preview");
  assert.equal(content.task.stage_id, 51);
  assert.equal(
    calls.some((call) => call.model === "project.task" && call.method === "create"),
    false,
  );
  assert.match(
    result.content[0].type === "text" ? result.content[0].text : "",
    /Not created yet/,
  );
});

test("odoo_create_ticket creates, assigns after create and verifies", async () => {
  const { tools, calls } = makeTools({ routes: baseRoutes() });

  const result = await tools.handlers.odoo_create_ticket({
    project_id: 7,
    name: "Corregir X",
    description: "Detalle del fix",
    ...HUBEET_PROPERTIES,
    priority: "2",
    category: "development",
    allocated_hours: 3,
    assign_to_me: true,
    initial_note: "Origen: auditoría interna",
    confirm: true,
  });
  const content = structuredContent<{
    status: string;
    task_id: number;
    url: string;
    assignee_user_ids: number[];
    warnings: string[];
  }>(result);

  assert.equal(content.status, "created");
  assert.equal(content.task_id, 555);
  assert.equal(content.url, "https://odoo.solunion.test/web#id=555&model=project.task");
  assert.deepEqual(content.assignee_user_ids, [16]);
  assert.deepEqual(content.warnings, []);

  const createCall = required(
    calls.find((call) => call.model === "project.task" && call.method === "create"),
  );
  const values = required(createCall.args[0]) as Record<string, unknown>;
  assert.equal(values.project_id, 7);
  assert.equal(values.stage_id, 51);
  assert.deepEqual(values.user_ids, [[5, 0, 0]]);
  assert.deepEqual(values.tag_ids, [[6, 0, [29]]]);
  assert.equal(values.priority, "2");
  assert.equal(values.task_category, "development");
  assert.equal(values.allocated_hours, 3);
  assert.equal(values.description, "<p>Detalle del fix</p>");
  const properties = values.task_properties as { name: string; value: unknown }[];
  assert.ok(
    properties.some(
      (property) =>
        property.name === "106715c8c6ef3e74" && property.value === "3343e6a982465084",
    ),
  );
  assert.ok(
    properties.some(
      (property) =>
        property.name === "0eb1641ec6cd068f" && property.value === "83a3ca517d718088",
    ),
  );

  const writeCall = required(
    calls.find((call) => call.model === "project.task" && call.method === "write"),
  );
  assert.deepEqual(writeCall.args, [[555], { user_ids: [[6, 0, [16]]] }]);
  assert.ok(
    calls.some(
      (call) => call.model === "project.task" && call.method === "message_post",
    ),
  );
  assert.match(
    result.content[0].type === "text" ? result.content[0].text : "",
    /Ticket created: #555/,
  );
});

test("odoo_create_ticket defaults Origen and Causa to Nuevo for Change request", async () => {
  const { tools, calls } = makeTools({ routes: baseRoutes() });

  await tools.handlers.odoo_create_ticket({
    project_id: 7,
    name: "Nueva feature",
    tag_names: ["Change request"],
    modulo: "platform",
    milestone_category: "Channels & Copilot",
    confirm: true,
  });

  const createCall = required(
    calls.find((call) => call.model === "project.task" && call.method === "create"),
  );
  const values = required(createCall.args[0]) as Record<string, unknown>;
  const properties = values.task_properties as { name: string; value: unknown }[];
  assert.ok(
    properties.some(
      (property) =>
        property.name === "0eb1641ec6cd068f" && property.value === "7526043c43c2dc86",
    ),
  );
  assert.ok(
    properties.some(
      (property) =>
        property.name === "4d3145f9416a115f" && property.value === "d67c3d10701269d7",
    ),
  );
});

test("odoo_create_ticket requires a tag for prj_hubeet", async () => {
  const { tools } = makeTools({ routes: baseRoutes() });
  await assert.rejects(
    tools.handlers.odoo_create_ticket({
      project_id: 7,
      name: "Sin etiqueta",
      modulo: "support",
      milestone_category: "Security & Hardening",
      origen: "UAT",
      causa_bug: "Nuevo",
      confirm: true,
    }),
    /A tag is required/,
  );
});

test("odoo_create_ticket requires structured properties for prj_hubeet", async () => {
  const { tools } = makeTools({ routes: baseRoutes() });
  await assert.rejects(
    tools.handlers.odoo_create_ticket({
      project_id: 7,
      name: "Sin propiedades",
      tag_ids: [29],
      modulo: "support",
      confirm: true,
    }),
    /milestone_category is required/,
  );
});

test("odoo_create_ticket rejects unknown tag names", async () => {
  const { tools } = makeTools({ routes: baseRoutes() });
  await assert.rejects(
    tools.handlers.odoo_create_ticket({
      project_id: 7,
      name: "Tag inexistente",
      tag_names: ["No existe"],
      modulo: "support",
      milestone_category: "Security & Hardening",
      origen: "UAT",
      causa_bug: "Nuevo",
      confirm: true,
    }),
    /Unknown tag\(s\): No existe/,
  );
});

test("odoo_create_ticket can create missing tags on request", async () => {
  const { tools, calls } = makeTools({
    routes: baseRoutes({
      "project.tags:create": () => 77,
      "project.tags:read": (args) =>
        (args[0] as number[]).map((id) => ({ id, name: `Nuevo ${id}` })),
    }),
  });

  await tools.handlers.odoo_create_ticket({
    project_id: 7,
    name: "Con tag nuevo",
    tag_names: ["Nuevo"],
    create_missing_tags: true,
    modulo: "support",
    milestone_category: "Security & Hardening",
    origen: "UAT",
    causa_bug: "Nuevo",
    confirm: true,
  });

  assert.ok(
    calls.some((call) => call.model === "project.tags" && call.method === "create"),
  );
  const createCall = required(
    calls.find((call) => call.model === "project.task" && call.method === "create"),
  );
  const values = required(createCall.args[0]) as Record<string, unknown>;
  assert.deepEqual(values.tag_ids, [[6, 0, [77]]]);
});

test("odoo_create_ticket rejects structured properties on unknown projects", async () => {
  const { tools } = makeTools({
    routes: baseRoutes({
      "project.project:read": () => [{ id: 64, name: "prj_hubeet_intec" }],
    }),
  });

  await assert.rejects(
    tools.handlers.odoo_create_ticket({
      project_id: 64,
      name: "Ticket INTEC",
      modulo: "support",
      confirm: true,
    }),
    /does not use structured task properties/,
  );
});

test("odoo_create_ticket supports generic projects with raw properties", async () => {
  const { tools, calls } = makeTools({
    routes: baseRoutes({
      "project.project:read": () => [{ id: 64, name: "prj_hubeet_intec" }],
      "project.task:read": () => [
        {
          id: 555,
          name: "Ticket INTEC",
          project_id: [64, "prj_hubeet_intec"],
          stage_id: [462, "Solúnika: Backlog"],
          user_ids: [],
          tag_ids: [],
        },
      ],
    }),
  });

  await tools.handlers.odoo_create_ticket({
    project_id: 64,
    name: "Ticket INTEC",
    properties: [{ name: "campo_custom", value: "x" }],
    confirm: true,
  });

  const createCall = required(
    calls.find((call) => call.model === "project.task" && call.method === "create"),
  );
  const values = required(createCall.args[0]) as Record<string, unknown>;
  assert.equal(values.stage_id, undefined);
  assert.deepEqual(values.task_properties, [{ name: "campo_custom", value: "x" }]);
});

test("odoo_create_ticket validates priority, category and deadline", async () => {
  const { tools } = makeTools({ routes: baseRoutes() });
  const base = {
    project_id: 7,
    name: "Validaciones",
    ...HUBEET_PROPERTIES,
    confirm: true,
  };

  await assert.rejects(
    tools.handlers.odoo_create_ticket({ ...base, priority: "9" }),
    /priority must be 0\.\.3/,
  );
  await assert.rejects(
    tools.handlers.odoo_create_ticket({ ...base, category: "nope" }),
    /category "nope" is not valid/,
  );
  await assert.rejects(
    tools.handlers.odoo_create_ticket({ ...base, date_deadline: "01/02/2026" }),
    /date_deadline must use YYYY-MM-DD/,
  );
});

test("odoo_create_ticket requires task_properties field when properties are used", async () => {
  const { tools } = makeTools({
    routes: baseRoutes(),
    deps: {
      getAvailableFields: async (_model, fields) =>
        fields.filter((field) => field !== "task_properties"),
    },
  });

  await assert.rejects(
    tools.handlers.odoo_create_ticket({
      project_id: 7,
      name: "Sin campo",
      ...HUBEET_PROPERTIES,
      confirm: true,
    }),
    /properties \(task_properties\) is not available/,
  );
});

test("odoo_create_ticket rejects unknown projects", async () => {
  const { tools } = makeTools({
    routes: baseRoutes({ "project.project:read": () => [] }),
  });
  await assert.rejects(
    tools.handlers.odoo_create_ticket({
      project_id: 999,
      name: "X",
      confirm: true,
    }),
    /Project not found: 999/,
  );
});

test("odoo_create_ticket enforces sprint stage requirements", async () => {
  const { tools, calls } = makeTools({
    routes: baseRoutes({
      "project.task.type:read": (args) => {
        const id = (args[0] as number[])[0];
        return id === 182
          ? [{ id: 182, name: "to do - sprint (Hubeet)" }]
          : [{ id: 51, name: "Inbox (Hubeet)" }];
      },
    }),
  });
  const base = {
    project_id: 7,
    name: "Sprint ticket",
    ...HUBEET_PROPERTIES,
    stage_id: 182,
    confirm: true,
  };

  await assert.rejects(
    tools.handlers.odoo_create_ticket({ ...base }),
    /Stage "to do - sprint" requires: sprints, assignee_user_ids or assign_to_me, allocated_hours/,
  );

  await tools.handlers.odoo_create_ticket({
    ...base,
    sprints: [42],
    assign_to_me: true,
    allocated_hours: 6,
  });
  const createCall = required(
    calls.find((call) => call.model === "project.task" && call.method === "create"),
  );
  const values = required(createCall.args[0]) as Record<string, unknown>;
  const properties = values.task_properties as { name: string; value: unknown }[];
  assert.ok(
    properties.some(
      (property) =>
        property.name === "f579db17c900b385" &&
        JSON.stringify(property.value) === '["42"]',
    ),
  );
});

test("odoo_create_ticket rejects missing assignee users", async () => {
  const { tools } = makeTools({
    routes: baseRoutes({ "res.users:read": () => [] }),
  });
  await assert.rejects(
    tools.handlers.odoo_create_ticket({
      project_id: 7,
      name: "Asignado inválido",
      ...HUBEET_PROPERTIES,
      assign_to_me: true,
      confirm: true,
    }),
    /Assignee user\(s\) not found: 16/,
  );
});
