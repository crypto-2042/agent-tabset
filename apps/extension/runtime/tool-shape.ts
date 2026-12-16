import { safeParse, JsonValueSchema } from '@agent-tabset/protocol';
import type { JsonValue, ToolDescriptor } from '@agent-tabset/protocol';

// Structural checks only. Never compile untrusted patterns or resolve remote refs.
export function matchesShape(schema: JsonValue, value: JsonValue): boolean {
  if (typeof schema === 'boolean') return schema;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema))
    return false;
  const type = schema['type'];
  const actual =
    value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (
    type !== undefined &&
    !(Array.isArray(type) ? type : [type]).some(
      (t) => t === actual || (t === 'integer' && Number.isInteger(value)),
    )
  )
    return false;
  if (Array.isArray(value)) {
    const items = schema['items'];
    return (
      items === undefined ||
      Array.isArray(items) ||
      value.every((item) => matchesShape(items, item))
    );
  }
  if (value === null || typeof value !== 'object') return true;
  const required = schema['required'];
  if (
    Array.isArray(required) &&
    required.some(
      (key) => typeof key !== 'string' || !Object.hasOwn(value, key),
    )
  )
    return false;
  const fields = schema['properties'];
  for (const [key, item] of Object.entries(value)) {
    if (
      fields &&
      typeof fields === 'object' &&
      !Array.isArray(fields) &&
      Object.hasOwn(fields, key)
    ) {
      if (!matchesShape(fields[key] ?? false, item)) return false;
    } else if (
      schema['additionalProperties'] === false &&
      !schema['patternProperties']
    )
      return false;
  }
  return true;
}

export function matchesOutput(tool: ToolDescriptor, raw: JsonValue): boolean {
  if (!tool.outputSchema) return true;
  if (tool.source === 'native' && typeof raw === 'string') {
    try {
      const decoded: unknown = JSON.parse(raw);
      const result = safeParse(JsonValueSchema, decoded);
      return result.success && matchesShape(tool.outputSchema, result.output);
    } catch {
      return matchesShape(tool.outputSchema, raw);
    }
  }
  return matchesShape(tool.outputSchema, raw);
}
