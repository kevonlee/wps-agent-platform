import { unzipSync } from "fflate";

export interface DocumentTextResult {
  text: string;
  note?: string;
}

const MAX_XML_BYTES = 40 * 1024 * 1024;
const MAX_TEXT_CHARS = 500_000;
const decoder = new TextDecoder("utf-8");

function decodeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number.parseInt(code, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function cleanupText(value: string): string {
  return value
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

function wordXmlToText(xml: string): string {
  const body = xml
    .replace(/<w:tab\b[^>]*\/>/g, "\t")
    .replace(/<w:br\b[^>]*\/>/g, "\n")
    .replace(/<\/w:tc>/g, "\t")
    .replace(/<\/w:tr>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, "");
  return cleanupText(decodeXml(body));
}

function slideXmlToText(xml: string): string {
  const body = xml
    .replace(/<a:br\b[^>]*\/>/g, "\n")
    .replace(/<\/a:p>/g, "\n")
    .replace(/<[^>]+>/g, "");
  return cleanupText(decodeXml(body));
}

function extractDocx(buffer: Uint8Array): DocumentTextResult {
  const files = unzipSync(buffer, {
    filter: (file) => file.name === "word/document.xml" && file.originalSize <= MAX_XML_BYTES,
  });
  const xml = files["word/document.xml"];
  if (!xml) return { text: "", note: "DOCX 文件缺少 word/document.xml，无法抽取文本" };
  return { text: wordXmlToText(decoder.decode(xml)) };
}

function extractPptx(buffer: Uint8Array): DocumentTextResult {
  const files = unzipSync(buffer, {
    filter: (file) => /^ppt\/slides\/slide\d+\.xml$/.test(file.name) && file.originalSize <= MAX_XML_BYTES,
  });
  const names = Object.keys(files).sort((left, right) => {
    const leftNo = Number(left.match(/slide(\d+)\.xml$/)?.[1] ?? 0);
    const rightNo = Number(right.match(/slide(\d+)\.xml$/)?.[1] ?? 0);
    return leftNo - rightNo;
  });
  if (!names.length) return { text: "", note: "PPTX 文件缺少幻灯片内容，无法抽取文本" };
  const slides = names
    .map((name, index) => `## 第 ${index + 1} 页\n${slideXmlToText(decoder.decode(files[name]))}`)
    .filter((item) => item.trim());
  return { text: cleanupText(slides.join("\n\n")) };
}

function cellText(cellXml: string, sharedStrings: string[]): string {
  const attrs = cellXml.match(/^<c\b([^>]*)>/)?.[1] ?? "";
  const type = attrs.match(/\bt="([^"]+)"/)?.[1] ?? "";
  if (type === "inlineStr") {
    const texts = [...cellXml.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((match) => decodeXml(match[1] ?? ""));
    return texts.join("");
  }
  const raw = cellXml.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "";
  if (!raw) return "";
  if (type === "s") {
    const index = Number(raw);
    return Number.isInteger(index) ? sharedStrings[index] ?? "" : "";
  }
  return decodeXml(raw);
}

function extractXlsx(buffer: Uint8Array): DocumentTextResult {
  const files = unzipSync(buffer, {
    filter: (file) => file.originalSize <= MAX_XML_BYTES && (
      file.name === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(file.name)
    ),
  });
  const sharedXml = files["xl/sharedStrings.xml"];
  const sharedStrings: string[] = [];
  if (sharedXml) {
    const xml = decoder.decode(sharedXml);
    for (const match of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const texts = [...(match[1] ?? "").matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((item) => decodeXml(item[1] ?? ""));
      sharedStrings.push(texts.join(""));
    }
  }
  const sheetNames = Object.keys(files).filter((name) => name.startsWith("xl/worksheets/")).sort((left, right) => {
    const leftNo = Number(left.match(/sheet(\d+)\.xml$/)?.[1] ?? 0);
    const rightNo = Number(right.match(/sheet(\d+)\.xml$/)?.[1] ?? 0);
    return leftNo - rightNo;
  });
  if (!sheetNames.length) return { text: "", note: "XLSX 文件缺少工作表内容，无法抽取文本" };
  const sheets = sheetNames.map((name, index) => {
    const xml = decoder.decode(files[name]);
    const rows = (xml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) ?? []).map((rowXml) => {
      const cells = (rowXml.match(/<c\b[^>]*>[\s\S]*?<\/c>/g) ?? []).map((cell) => cellText(cell, sharedStrings));
      return cells.join(" | ").trim();
    }).filter(Boolean);
    return `## 工作表 ${index + 1}\n${rows.join("\n")}`.trim();
  });
  return { text: cleanupText(sheets.join("\n\n")) };
}

function decodePlainText(buffer: Uint8Array): string {
  const text = decoder.decode(buffer).replace(/^\uFEFF/, "");
  return cleanupText(text);
}

export function extractDocumentText(buffer: Uint8Array, fileName: string, mime?: string): DocumentTextResult {
  const lower = fileName.toLowerCase();
  const mimeLower = (mime ?? "").toLowerCase();
  try {
    if (lower.endsWith(".docx") || mimeLower.includes("wordprocessingml")) return extractDocx(buffer);
    if (lower.endsWith(".xlsx") || mimeLower.includes("spreadsheetml")) return extractXlsx(buffer);
    if (lower.endsWith(".pptx") || mimeLower.includes("presentationml")) return extractPptx(buffer);
    if (
      /\.(txt|md|markdown|csv|tsv|json|xml|html?|log|yaml|yml)$/i.test(lower)
      || mimeLower.startsWith("text/")
      || mimeLower === "application/json"
    ) {
      const text = decodePlainText(buffer);
      return text ? { text } : { text: "", note: "文件内容为空" };
    }
    return { text: "", note: "该文件格式暂不支持文本抽取，已保存原文件" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { text: "", note: `文本抽取失败：${message.slice(0, 200)}` };
  }
}
