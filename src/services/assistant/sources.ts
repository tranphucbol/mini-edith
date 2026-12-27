/** One page an answer names, numbered as the sources block prints it. */
export interface AssistantSource {
  /** The number shown in the sources block as `[n]`. */
  number: number;
  title?: string;
  url: string;
}

/** A number an answer cites; without a `url` it is no web page, and without a `title` nothing is known of it. */
export type NumberedSource = Omit<AssistantSource, "url"> & { url?: string };

/** Formats the sources block printed under an answer. Empty when nothing was consulted. */
export function formatSources(sources: readonly NumberedSource[]): string {
  if (sources.length === 0) return "";
  const lines = sources.map(({ number, title, url }) =>
    url === undefined
      ? `[${number}] ${title === undefined ? "no source" : `${title} (no web address)`}`
      : `[${number}] ${title ?? url}\n    ${url}`,
  );
  return `Sources:\n${lines.join("\n")}`;
}
