/** 递归变换 JSON 值中的字符串；内容未变的数组与对象保持原引用。 */
export function mapJsonStrings<T>(value: T, transform: (text: string, key?: string) => string): T {
  const visit = (node: unknown, key?: string): unknown => {
    if (typeof node === "string") return transform(node, key);
    if (Array.isArray(node)) {
      const mapped = node.map((item) => visit(item));
      return mapped.some((item, index) => item !== node[index]) ? mapped : node;
    }
    if (node !== null && typeof node === "object") {
      const entries = Object.entries(node);
      const mapped = entries.map(([entryKey, entryValue]) => [entryKey, visit(entryValue, entryKey)] as const);
      return mapped.some(([, entryValue], index) => entryValue !== entries[index][1]) ? Object.fromEntries(mapped) : node;
    }
    return node;
  };
  return visit(value) as T;
}
