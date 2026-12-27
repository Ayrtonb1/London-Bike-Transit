// TfL Colour Standard, section 6.
const OVERGROUND_COLORS = new Map([
  ["liberty", "#5D6061"],
  ["lioness", "#FAA61A"],
  ["mildmay", "#0077AD"],
  ["suffragette", "#5BBD72"],
  ["weaver", "#823A62"],
  ["windrush", "#ED1B00"],
]);

export function getOvergroundColor(lineId?: string, lineName?: string): string {
  const id = lineId?.trim().toLowerCase();
  const name = lineName?.trim().toLowerCase().replace(/(?:[\s-]+line)$/, "");
  return OVERGROUND_COLORS.get(id ?? "") ?? OVERGROUND_COLORS.get(name ?? "") ?? "#ea580c";
}
