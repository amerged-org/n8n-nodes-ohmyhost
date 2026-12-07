import type { IExecuteFunctions } from "n8n-workflow";
import { randomUUID } from "node:crypto";
import {
  allProjects,
  environment,
  jsonArray,
  names,
  request,
  rows,
  safeExport,
  SafeError,
  safeWebhook,
  segment,
  tableColumns,
  text,
  ulid,
  type JsonObject,
} from "./GenericFunctions";

export async function executeOperation(
  context: IExecuteFunctions,
  index: number,
): Promise<JsonObject | JsonObject[]> {
  const p = (name: string, fallback?: string | number | boolean): unknown =>
    context.getNodeParameter(name, index, fallback);
  const resource = p("resource");
  const operation = p("operation");
  const project = () => `/v1/projects/${ulid(p("projectId"), "project ID")}`;
  const env = () => environment(p("environment"));
  const key = () => randomUUID();
  const confirm = () => {
    if (p("confirmRemoval") !== true)
      throw new SafeError(
        "Confirm removal after reviewing its effect on subscribers",
      );
  };
  if (resource === "project") {
    if (operation === "getMany") {
      if (p("returnAll", false) === true) return allProjects(context);
      const limit = p("limit", 50);
      if (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > 100)
        throw new SafeError("Limit must be an integer from 1 to 100");
      return rows(
        await request(context, "GET", "/v1/projects", undefined, {
          limit: Number(limit),
        }),
      );
    }
    if (operation === "get") return request(context, "GET", project());
    if (operation === "status")
      return request(context, "GET", `${project()}/status`);
    if (operation === "create") {
      const name = text(p("projectName"), "project name", 128);
      if (
        name !== name.trim() ||
        [...name].some(
          (character) =>
            character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        )
      )
        throw new SafeError(
          "Project name must not contain control characters or surrounding whitespace",
        );
      const region = p("region");
      const dataMode = p("dataMode");
      const access = p("devAccessMode");
      if (
        !["us", "eu"].includes(String(region)) ||
        !["shared", "isolated"].includes(String(dataMode)) ||
        !["protected", "public"].includes(String(access))
      )
        throw new SafeError("Choose a region, data mode and Dev access mode");
      const includeDev = p("includeDevelopment", true);
      if (typeof includeDev !== "boolean")
        throw new SafeError("Choose whether to include the Dev site");
      return request(
        context,
        "POST",
        "/v1/projects",
        {
          organization_id: ulid(p("organizationId"), "workspace ID"),
          name,
          region,
          data_mode: dataMode,
          dev_access_mode: access,
          ...(includeDev ? {} : { include_development_environment: false }),
        },
        undefined,
        key(),
      );
    }
  }
  if (resource === "operation" && operation === "get")
    return request(
      context,
      "GET",
      `/v1/operations/${ulid(p("operationId"), "operation ID")}`,
    );
  if (resource === "database") {
    if (operation === "query" || operation === "write") {
      const statement = text(
        p("statement"),
        "SQL statement",
        operation === "query" ? 4096 : 65536,
      );
      if (
        !(
          operation === "query"
            ? /^\s*(SELECT|WITH)\b/i
            : /^\s*(INSERT|UPDATE|DELETE)\b/i
        ).test(statement)
      )
        throw new SafeError(
          operation === "query"
            ? "Read queries must start with SELECT or WITH"
            : "Write statements must start with INSERT, UPDATE or DELETE",
        );
      if (
        operation === "write" &&
        new TextEncoder().encode(statement).length > 65536
      )
        throw new SafeError("SQL statement exceeds 64 KiB");
      const parameters = jsonArray(
        p("parameters", "[]"),
        "parameters",
        operation === "query" ? 50 : 100,
        operation === "query",
      );
      const result = await request(
        context,
        "POST",
        `${project()}/database/${operation}`,
        { environment: env(), statement, parameters },
        undefined,
        operation === "write" ? key() : undefined,
      );
      if (operation === "write" && result.state !== "succeeded") {
        const operationId =
          typeof result.operation_id === "string" &&
          /^[0-9A-HJKMNP-TV-Z]{26}$/.test(result.operation_id)
            ? result.operation_id
            : undefined;
        const state = ["running", "failed"].includes(String(result.state))
          ? String(result.state)
          : "incomplete";
        throw new SafeError(
          `SQL write is ${state}.${operationId ? ` Operation ID: ${operationId}.` : ""} Inspect the operation before retrying.`,
          { state, ...(operationId ? { operation_id: operationId } : {}) },
        );
      }
      return result;
    }
    if (operation === "createTable") {
      const table = text(p("table"), "table name");
      if (!/^[a-z_][a-z0-9_]{0,62}$/.test(table) || table.startsWith("pg_"))
        throw new SafeError(
          "Use a lowercase application table name without the pg_ prefix",
        );
      const columns = tableColumns(p("columns"));
      const body: JsonObject = { environment: env(), table, columns };
      const primaryKey = p("primaryKey", "[]");
      if (
        primaryKey !== "" &&
        primaryKey !== undefined &&
        jsonArray(primaryKey, "primary key", 8).length > 0
      ) {
        const keys = names(primaryKey, "primary key", 8);
        if (
          keys.some(
            (k) => !columns.some((c) => c.name === k && c.nullable !== true),
          )
        )
          throw new SafeError(
            "Primary key columns must exist and must not be nullable",
          );
        body.primary_key = keys;
      }
      return request(
        context,
        "POST",
        `${project()}/database/tables`,
        body,
        undefined,
        key(),
      );
    }
    if (operation === "executeSql") {
      const mode = p("sqlMode", "read");
      if (!["read", "write", "admin"].includes(String(mode)))
        throw new SafeError("Invalid SQL execution mode");
      const sql = text(p("sql"), "SQL", 262144);
      if (new TextEncoder().encode(sql).length > 262144)
        throw new SafeError("SQL exceeds 256 KiB");
      const transaction = p("transaction", true);
      if (typeof transaction !== "boolean")
        throw new SafeError("Invalid transaction flag");
      if (mode === "read" && !transaction)
        throw new SafeError("Read mode requires transaction to be enabled");
      const maxRows = p("maxRows", 200);
      if (
        !Number.isInteger(maxRows) ||
        Number(maxRows) < 1 ||
        Number(maxRows) > 1000
      )
        throw new SafeError("Max rows must be an integer from 1 to 1000");
      const body: JsonObject = {
        environment: env(),
        mode: String(mode),
        sql,
        transaction,
        max_rows: Number(maxRows),
      };
      const rawParams = p("sqlParameters", "");
      if (
        rawParams !== "" &&
        rawParams !== undefined &&
        rawParams !== null &&
        !(typeof rawParams === "string" && !rawParams.trim())
      ) {
        const params = jsonArray(rawParams, "parameters", 100, false);
        if (params.length > 0) body.params = params;
      }
      return request(context, "POST", `${project()}/database/sql`, body);
    }
  }
  if (resource === "watch") {
    if (operation === "getMany")
      return rows(
        await request(
          context,
          "GET",
          `${project()}/database/watches`,
          undefined,
          { environment: env() },
        ),
      );
    if (operation === "create") {
      const schema = names([p("schema", "public")], "schema", 1)[0];
      const table = names([p("table")], "table", 1)[0];
      if (
        ["pgcf", "ohmyhost", "information_schema"].includes(schema) ||
        schema.startsWith("pg_")
      )
        throw new SafeError("System schemas cannot be watched");
      const columns = names(p("watchColumns"), "published columns");
      const operations = jsonArray(p("watchOperations"), "watch operations", 3);
      if (
        !operations.length ||
        operations.some(
          (o) => !["insert", "update", "delete"].includes(String(o)),
        ) ||
        new Set(operations).size !== operations.length
      )
        throw new SafeError(
          "Choose unique insert, update and/or delete operations",
        );
      const idem = key();
      const environmentName = env();
      const existing = rows(
        await request(
          context,
          "GET",
          `${project()}/database/watches`,
          undefined,
          { environment: environmentName },
        ),
      );
      const watch = existing.find(
        (w) => w.schema === schema && w.table === table,
      );
      if (watch && p("replaceExisting", false) !== true) {
        const sameSet = (left: unknown, right: unknown[]) =>
          Array.isArray(left) &&
          left.length === right.length &&
          new Set(left).size === right.length &&
          right.every((item) => left.includes(item));
        if (
          sameSet(watch.columns, columns) &&
          sameSet(watch.operations, operations)
        )
          return watch;
        throw new SafeError(
          "A different watch already exists. Review all subscribers before explicitly allowing replacement",
        );
      }
      return request(
        context,
        "POST",
        `${project()}/database/watches`,
        { environment: environmentName, schema, table, columns, operations },
        undefined,
        idem,
      );
    }
    if (operation === "delete") {
      confirm();
      return request(
        context,
        "DELETE",
        `${project()}/database/watches/${segment(p("watchId"), "watch ID")}`,
        undefined,
        { environment: env() },
        key(),
      );
    }
  }
  if (resource === "webhook") {
    if (operation === "getMany")
      return safeWebhook(
        rows(
          await request(
            context,
            "GET",
            `${project()}/database/webhooks`,
            undefined,
            { environment: env() },
          ),
        ),
      ) as JsonObject[];
    if (operation === "create") {
      const url = text(p("url"), "HTTPS receiver URL", 2048);
      let target: URL | undefined;
      try {
        target = new URL(url);
      } catch {
        target = undefined;
      }
      if (!target) throw new SafeError("Enter a valid HTTPS receiver URL");
      if (target.protocol !== "https:" || target.username || target.password)
        throw new SafeError(
          "Enter a valid HTTPS receiver URL without embedded credentials",
        );
      const eventTypes = jsonArray(p("eventTypes"), "event types", 16);
      if (
        !eventTypes.length ||
        eventTypes.some(
          (e) =>
            typeof e !== "string" ||
            !/^(?:data\.(?:\*|[a-z][a-z0-9_]{0,47})|database\.(?:created|ready|woke|slept|suspended|resized|deleted))$/.test(
              e,
            ),
        ) ||
        new Set(eventTypes).size !== eventTypes.length
      )
        throw new SafeError("Choose valid unique database event types");
      return safeWebhook(
        await request(
          context,
          "POST",
          `${project()}/database/webhooks`,
          { url, event_types: eventTypes },
          { environment: env() },
          key(),
        ),
      ) as JsonObject;
    }
    if (operation === "test")
      return safeWebhook(
        await request(
          context,
          "POST",
          `${project()}/database/webhooks/${segment(p("webhookId"), "webhook ID")}/test`,
          undefined,
          { environment: env() },
          key(),
        ),
      ) as JsonObject;
    if (operation === "delete") {
      confirm();
      return safeWebhook(
        await request(
          context,
          "DELETE",
          `${project()}/database/webhooks/${segment(p("webhookId"), "webhook ID")}`,
          undefined,
          { environment: env() },
          key(),
        ),
      ) as JsonObject;
    }
  }
  if (resource === "export") {
    if (operation === "request") {
      const credentials = await context.getCredentials("ohmyhostApi");
      const password = credentials.zipPassword;
      if (
        typeof password !== "string" ||
        !password.trim() ||
        [...password].length < 12 ||
        new TextEncoder().encode(password).length > 1024
      )
        throw new SafeError(
          "Set and securely retain a ZIP password of at least 12 characters (at most 1024 bytes) in the ohmyho.st credential before requesting an export",
        );
      return safeExport(
        await request(
          context,
          "POST",
          `${project()}/exports`,
          { password },
          undefined,
          key(),
        ),
        false,
      );
    }
    if (operation === "get") {
      const projectId = ulid(p("projectId"), "project ID");
      const exportId = ulid(p("exportId"), "export ID");
      const path = `/v1/projects/${projectId}/exports/${exportId}`;
      const data = await request(context, "GET", path);
      const status = safeExport(data, false);
      const archive = status.archive as JsonObject | null | undefined;
      if (p("includeDownloadUrl", false) !== true || !archive) return status;

      if (
        data.id !== exportId ||
        data.project_id !== projectId ||
        data.state !== "succeeded"
      )
        throw new SafeError("Unexpected SQL export archive response");
      const retainedUntil = Date.parse(String(archive.expires_at ?? ""));
      if (!Number.isFinite(retainedUntil))
        throw new SafeError("Unexpected SQL export archive expiry");
      if (retainedUntil - Date.now() < 24 * 60 * 60 * 1000) return status;

      const link = await request(context, "POST", `${path}/download-links`);
      const url = link.download_url;
      const expiry = link.download_expires_at;
      let parsed: URL | undefined;
      if (typeof url === "string" && url.trim() === url) {
        try {
          parsed = new URL(url);
        } catch {
          // Return the same safe error for malformed or mismatched capabilities.
        }
      }
      const expires = typeof expiry === "string" ? Date.parse(expiry) : NaN;
      if (
        link.id !== exportId ||
        link.project_id !== projectId ||
        parsed?.protocol !== "https:" ||
        parsed.username ||
        parsed.password ||
        parsed.hash ||
        !Number.isFinite(expires) ||
        expires <= Date.now() ||
        expires > retainedUntil
      )
        throw new SafeError("Unexpected SQL export download link response");
      return {
        ...status,
        archive: { ...archive, download_url: url, download_expires_at: expiry },
      };
    }
  }
  throw new SafeError("Choose a supported resource and operation");
}
