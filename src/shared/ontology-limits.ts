/** The default for foundry.ontology.max_tables in the Go API. */
export const DEFAULT_GENERATION_TABLE_LIMIT = 50;

/** Set by the local site's authenticated whoami proxy, outside the static app shell. */
export const GENERATION_TABLE_LIMIT_HEADER = "x-foundry-generation-table-limit";

/** A nonpositive configured limit disables the cap, as in GenerateOntology. */
export function generationTableLimit(local: boolean, setting?: string): number {
  if (!local || setting === undefined) return DEFAULT_GENERATION_TABLE_LIMIT;
  // The API's mapstructure int decoder treats an explicit empty value as zero
  // and calls Go's strconv.ParseInt(base 0). A leading zero is octal.
  if (setting === "") return 0;
  const parsed =
    /^([+-]?)(0x(?:_?[\da-f])+|0b(?:_?[01])+|0o(?:_?[0-7])+|0(?:_?[0-7])*|[1-9](?:_?\d)*)$/i.exec(
      setting,
    );
  if (!parsed || parsed[0] !== setting) return DEFAULT_GENERATION_TABLE_LIMIT;
  const digits = parsed[2].replaceAll("_", "");
  const magnitude = BigInt(
    /^0\d/.test(digits) ? `0o${digits.slice(1)}` : digits,
  );
  const signed = parsed[1] === "-" ? -magnitude : magnitude;
  if (BigInt.asIntN(64, signed) !== signed)
    return DEFAULT_GENERATION_TABLE_LIMIT;
  // JavaScript collections cannot contain more entries than a safe integer.
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Number(signed)));
}
