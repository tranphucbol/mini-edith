export function printOutput(value: unknown, json: boolean, columns?: string[]): void {
  if (json) {
    console.log(JSON.stringify(value, null, 2));
    return;
  }
  if (typeof value === "string") {
    process.stdout.write(value.endsWith("\n") ? value : `${value}\n`);
    return;
  }
  const rows = Array.isArray(value) ? value : [value];
  if (rows.length === 0) {
    console.log("No results.");
    return;
  }
  console.log(formatTable(rows as Array<Record<string, unknown>>, columns));
}

export function formatTable(rows: Array<Record<string, unknown>>, selectedColumns?: string[]): string {
  const availableColumns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const columns = selectedColumns ?? availableColumns;
  const unknownColumns = columns.filter((column) => !availableColumns.includes(column));
  if (unknownColumns.length > 0) {
    throw new Error(`Unknown table column(s): ${unknownColumns.join(", ")}. Available: ${availableColumns.join(", ")}`);
  }

  const values = rows.map((row) => columns.map((column) => display(row[column])));
  const widths = columns.map((column, index) => Math.max(column.length, ...values.map((row) => row[index].length)));
  const header = columns.map((column, index) => column.toUpperCase().padEnd(widths[index])).join("  ");
  const divider = widths.map((width) => "-".repeat(width)).join("  ");
  const body = values.map((row) => row.map((cell, index) => cell.padEnd(widths[index])).join("  "));
  return [header, divider, ...body].join("\n");
}

function display(value: unknown): string {
  if (value === null || value === undefined) return "-";
  // Objects and arrays are routed to JSON.stringify, so `String` only ever sees a primitive here.
  // eslint-disable-next-line @typescript-eslint/no-base-to-string
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  // Matching control characters is the whole point: they are escaped so a cell cannot break the table.
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, (character) => {
    if (character === "\n") return "\\n";
    if (character === "\r") return "\\r";
    if (character === "\t") return "\\t";
    return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}
