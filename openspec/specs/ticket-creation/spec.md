# ticket-creation

## Purpose

Proporciona herramientas MCP para consultar las opciones válidas de un proyecto y crear tickets (`project.task`) en Odoo, incluyendo etapa, etiquetas, prioridad, categoría, horas, milestone, subtareas, asignados y las propiedades estándar de Hubeet (`task_properties`).

## Requirements

### Requirement: REQ-TICKETCREATE-001 — Opciones de formulario por proyecto
El servidor MUST exponer `odoo_get_ticket_form_options` (`project_id` requerido) para devolver, en una sola llamada, las etapas aplicables al proyecto, las etiquetas (`project.tags`), las categorías (`task_category`), las prioridades (`priority`), y las propiedades estándar del proyecto cuando estén configuradas.

Cuando `include_users` sea `true`, MUST buscar usuarios con `name_search` aplicando `user_query` y un límite entre 1 y 100 (default 50). Los usuarios MUST devolverse solo con `id` y `name`.

Si el proyecto no existe, MUST fallar con un error descriptivo.

#### Scenario: SCN-TICKETCREATE-001 — Opciones completas de prj_hubeet
- **WHEN** se invoca `odoo_get_ticket_form_options` con `project_id: 7`
- **THEN** devuelve etapas con `applicability`, etiquetas con `id`/`name`, categorías y prioridades con `value`/`label`, y las listas de `modulo`, `milestone_category`, `origen`, `causa_bug` y `estados` con sus hashes

#### Scenario: SCN-TICKETCREATE-002 — Proyecto inexistente o usuarios opcionales
- **WHEN** el `project_id` no existe, o `include_users` es falso
- **THEN** falla con `Project not found` en el primer caso y omite la consulta de usuarios en el segundo

---

### Requirement: REQ-TICKETCREATE-002 — Preview y creación confirmada de tickets
El servidor MUST exponer `odoo_create_ticket` (`project_id`, `name` y `confirm` requeridos).

Con `confirm !== true` MUST devolver un preview con los valores resueltos y las advertencias, sin ejecutar `create` ni ningún `write`. Con `confirm: true` MUST crear el registro con el nombre, proyecto y una descripción normalizada: si el texto no contiene etiquetas de bloque HTML MUST convertirlo a párrafos escapando entidades; si contiene HTML MUST preservarlo.

El preview MUST advertir cuando falten horas estimadas, asignados o etapa explícita.

#### Scenario: SCN-TICKETCREATE-003 — Preview sin escritura
- **WHEN** se invoca `odoo_create_ticket` sin `confirm: true`
- **THEN** devuelve `status: "preview"`, los valores resueltos y advertencias, y no llama a `project.task.create` ni `project.task.write`

#### Scenario: SCN-TICKETCREATE-004 — Creación con etapa, etiquetas y prioridad
- **WHEN** se invoca con `confirm: true`, `stage_id` (o `stage_name`), `tag_ids`/`tag_names` y `priority`
- **THEN** crea la tarea con `tag_ids: [[6, 0, ids]]`, la etapa resuelta y la prioridad validada en `0..3` (aceptando etiquetas Low/Medium/High/Urgent)

---

### Requirement: REQ-TICKETCREATE-003 — Validación de referencias y propiedades estándar
Antes de escribir, el servidor MUST validar que el proyecto, la etapa, las etiquetas, el milestone y la tarea padre existan y pertenezcan al proyecto; MUST rechazar nombres de etiqueta desconocidos salvo que `create_missing_tags` sea `true`; y MUST rechazar referencias a campos inexistentes en la instancia.

Para proyectos configurados (prj_hubeet) MUST exigir al menos una etiqueta y las propiedades `modulo`, `milestone_category`, `origen` y `causa_bug`, traduciendo etiquetas legibles a los hashes de `task_properties`. Cuando la etiqueta sea `Feature` o `Change request`, MUST asumir `origen` y `causa_bug` como `Nuevo` si no se especifican. En proyectos sin configuración MUST rechazar las propiedades de alto nivel y aceptar únicamente `properties: [{name, value}]`.

Cuando la etapa resuelta sea la de sprint de un proyecto configurado, MUST exigir `sprints`, al menos un asignado y `allocated_hours`.

#### Scenario: SCN-TICKETCREATE-005 — Estándar prj_hubeet incompleto
- **WHEN** se crea un ticket en `prj_hubeet` sin etiqueta, sin `milestone_category` o sin `modulo`
- **THEN** falla indicando la propiedad faltante y las opciones válidas, sin escribir en Odoo

#### Scenario: SCN-TICKETCREATE-006 — Feature con defaults y propiedades crudas
- **WHEN** se crea con etiqueta `Feature` sin `origen` ni `causa_bug`, o en un proyecto sin configuración con `properties`
- **THEN** usa `Nuevo`/`Nuevo` en el primer caso y envía las propiedades crudas tal cual en el segundo

#### Scenario: SCN-TICKETCREATE-009 — Etapa de sprint incompleta
- **WHEN** se crea en la etapa `to do - sprint` sin `sprints`, sin asignado o sin `allocated_hours`
- **THEN** falla indicando los campos faltantes, sin escribir en Odoo

---

### Requirement: REQ-TICKETCREATE-004 — Asignación diferida y verificación
El servidor MUST crear la tarea sin asignados (`user_ids: [[5, 0, 0]]`) y aplicar los asignados (incluido `assign_to_me`) en un `write` posterior, porque la validación de timesheet de Odoo rechaza el asignado durante `create`.

Después de crear MUST releer la tarea para verificar etapa, asignados y etiquetas, y MUST devolver `task_id`, `url` (cuando la sesión conoce la URL de Odoo) y advertencias si la asignación, la nota inicial o la verificación fallan.

#### Scenario: SCN-TICKETCREATE-007 — Creación con asignación posterior
- **WHEN** se crea un ticket con `assign_to_me: true`
- **THEN** el `create` envía `user_ids: [[5, 0, 0]]` y un `write` posterior envía `user_ids: [[6, 0, [uid]]]`

#### Scenario: SCN-TICKETCREATE-008 — Verificación tolerante
- **WHEN** la relectura posterior falla
- **THEN** la herramienta responde `status: "created"` con el `task_id` y una advertencia de verificación, sin reportar la creación como fallida
