import type { UrlCitation } from '../types';
import { normalizeExternalHttpUrl } from './url-utils';
import { markdownCodeMask } from '../utils/markdown-literals';

interface InlineLink { start: number; end: number; url: string; destinationStart: number; destinationEnd: number; hasTracking: boolean }

interface TextSpan { start: number; end: number }

/** Conservative inline link/image recognition; unrecognized Markdown is left alone. */
function scanInlineMarkdownTargets(text: string, mask = markdownCodeMask(text)): { links: InlineLink[]; spans: TextSpan[] } {
    const links: InlineLink[] = [];
    const spans: TextSpan[] = [];
    const opener = /(?<!\\)(!)?\[((?:\\.|[^\]\\\n])*)\]\(/g;
    for (const match of text.matchAll(opener)) {
        const start = match.index;
        const isImage = match[1] === '!';
        if (mask[start]) continue;
        let cursor = start + match[0].length;
        while (text[cursor] === ' ' || text[cursor] === '\t') cursor++;
        let destination = '';
        let destinationStart = cursor;
        let destinationEnd = cursor;
        if (text[cursor] === '<') {
            const end = text.indexOf('>', ++cursor);
            if (end < 0 || /\n/.test(text.slice(cursor, end))) continue;
            destinationStart = cursor; destinationEnd = end;
            destination = text.slice(cursor, end); cursor = end + 1;
        } else {
            let depth = 0;
            while (cursor < text.length) {
                const char = text[cursor];
                if (/\s/.test(char) || (char === ')' && depth === 0)) break;
                if (char === '\\' && cursor + 1 < text.length) { destination += text[cursor + 1]; cursor += 2; continue; }
                if (char === '(') depth++;
                if (char === ')') depth--;
                destination += char; cursor++;
            }
            if (depth !== 0) continue;
            destinationEnd = cursor;
        }
        // Optional quoted link title. Do not guess malformed or multiline links.
        const tail = /^(?:[ \t]+(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'))?[ \t]*\)/.exec(text.slice(cursor));
        if (!tail) continue;
        const end = cursor + tail[0].length;
        if (!mask[end - 1]) spans.push({ start, end });
        if (isImage) continue;
        const url = normalizeExternalHttpUrl(destination);
        if (url && !mask.subarray(start, end).some(Boolean)) links.push({ start, end, url, destinationStart, destinationEnd,
            hasTracking: [...new URL(destination).searchParams.keys()].some(key => /^utm_/i.test(key)) });
    }
    // 同时保护 Obsidian 双链 [[...]]，避免引文插断笔记双链。
    for (const match of text.matchAll(/(?<!\\)\[\[[^\]\n]+\]\]/g)) {
        const start = match.index;
        const end = start + match[0].length;
        if (!mask.subarray(start, end).some(Boolean)) spans.push({ start, end });
    }
    return { links, spans };
}

/** Clean only inline citation destinations, leaving code/images and link text
 * untouched. Run after annotation insertion so original offsets stay valid. */
export function normalizeCitationLinkUrls(markdown: string): string {
    let output = markdown;
    for (const link of scanInlineMarkdownTargets(markdown).links.reverse()) {
        if (!link.hasTracking) continue;
        output = `${output.slice(0, link.destinationStart)}${link.url}${output.slice(link.destinationEnd)}`;
    }
    return output;
}

function safeInsertionIndex(
    report: string,
    end: number,
    spans: TextSpan[],
    codeMask: Uint8Array,
): number {
    let pos = end;
    let changed = true;
    while (changed) {
        changed = false;
        const enclosing = spans.find(span => span.start < pos && pos < span.end);
        if (enclosing) {
            pos = enclosing.end;
            changed = true;
            continue;
        }
        if (pos > 0 && pos < report.length && codeMask[pos - 1] && codeMask[pos]) {
            while (pos < report.length && codeMask[pos]) pos++;
            changed = true;
            continue;
        }
        if (pos > 0 && pos < report.length) {
            const prev = report.charCodeAt(pos - 1);
            const next = report.charCodeAt(pos);
            if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
                pos++;
                changed = true;
            }
        }
    }
    return pos;
}

/** Deduplicate only at the annotated claim; never remove existing report text. */
export function insertPositionedCitationLinks(report: string, citations?: UrlCitation[]): string {
    const codeMask = markdownCodeMask(report);
    const { links, spans } = scanInlineMarkdownTargets(report, codeMask);
    const insertions: Array<{ insertAt: number; start: number; url: string; label: string }> = [];
    const used = new Set<string>();
    for (const citation of citations ?? []) {
        if (!Number.isSafeInteger(citation.startIndex) || !Number.isSafeInteger(citation.endIndex)
            || citation.startIndex! < 0 || citation.endIndex! <= citation.startIndex! || citation.endIndex! > report.length) {
            continue;
        }
        const url = normalizeExternalHttpUrl(citation.url);
        if (!url) continue;
        const start = citation.startIndex!;
        const end = citation.endIndex!;
        const insertAt = safeInsertionIndex(report, end, spans, codeMask);
        const key = `${insertAt}:${url}`;
        if (used.has(key)) continue;
        used.add(key);
        const alreadyLinked = links.some(link => link.url === url && (
            (link.start < insertAt && link.end > start)
            || (link.start >= insertAt && /^[ \t]*$/.test(report.slice(insertAt, link.start)))
            || (link.end <= insertAt && /^[ \t]*$/.test(report.slice(link.end, insertAt)))
        ));
        if (alreadyLinked) continue;
        const label = (citation.title?.trim() || url).replace(/[\\[\]]/g, '\\$&');
        insertions.push({ insertAt, start, url, label });
    }
    // 按最终安全插入点降序写入，确保所有偏移始终基于原始 report 坐标且不互相错位。
    insertions.sort((a, b) => b.insertAt - a.insertAt || b.start - a.start);
    let output = report;
    for (const item of insertions) {
        output = `${output.slice(0, item.insertAt)} [${item.label}](${item.url})${output.slice(item.insertAt)}`;
    }
    return normalizeCitationLinkUrls(output);
}
