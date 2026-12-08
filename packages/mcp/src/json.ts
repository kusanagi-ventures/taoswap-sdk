/** A JSON object, as an API answer or a schema node holds them. */
export type JsonObject = Record<string, unknown>;

export const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** `text` within `max` characters, its end replaced by "..." when it is cut. */
export const ellipsis = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 3)}...` : text);
