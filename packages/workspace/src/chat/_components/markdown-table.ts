import type { ExtraProps } from "streamdown";

type Element = NonNullable<ExtraProps["node"]>;
type Parent = Pick<Element, "children">;

function elements(node: Parent) {
  return node.children.filter((child) => child.type === "element");
}

function cellText(node: Element): string {
  return node.children
    .map((child) => {
      if (child.type === "text") return child.value;
      if (child.type === "element" && child.tagName !== "img")
        return cellText(child);
      return "\uFFFC";
    })
    .join("");
}

const number =
  /^[+−-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?|\.\d+)(?:\s*[%％])?$/;

function alignTable(table: Element) {
  const rows = elements(table).flatMap(elements).map(elements);
  const [headers, ...body] = rows;
  headers?.forEach((header, index) => {
    if (header.properties.align) return;
    let numeric = false;
    for (const row of body) {
      const cell = row[index];
      const value = cell && cellText(cell).trim();
      if (!value) continue;
      if (!number.test(value)) return;
      numeric = true;
    }
    if (numeric) {
      for (const row of rows) {
        if (row[index]) row[index].properties.align ??= "right";
      }
    }
  });
}

// Run after sanitization, before Streamdown converts GFM align to text-align.
export function alignNumericColumns() {
  return function visit(parent: Parent) {
    for (const child of elements(parent)) {
      if (child.tagName === "table") alignTable(child);
      else visit(child);
    }
  };
}
