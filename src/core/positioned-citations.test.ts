import { describe, expect, it } from 'vitest';
import { insertPositionedCitationLinks as insert } from './positioned-citations';
import { parseGeminiGenerateResponse } from './provider-response-parsers';
const url = 'https://example.test/paper';
const citation = (startIndex: number, endIndex: number, source = url) => ({ url: source, title: 'Full paper title', startIndex, endIndex });

describe('local positioned citation deduplication', () => {
    it('cleans tracking parameters after citation insertion while preserving original annotation offsets and useful query data', () => {
        const tracked = 'https://example.test/paper?chapter=3&title=two%20words&signature=abc~x&utm_source=openai&UTM_campaign=review#p5';
        const cleaned = 'https://example.test/paper?chapter=3&title=two%20words&signature=abc~x#p5';
        const first = `甲 [来源](${tracked})。`;
        const report = `${first}\n\n第二结论。`;
        expect(insert(report, [citation(0, first.length, tracked), citation(first.length + 2, report.length - 1, tracked)]))
            .toBe(`甲 [来源](${cleaned})。\n\n第二结论 [Full paper title](${cleaned})。`);
    });
    it('preserves the existing short link instead of appending the same URL and full title', () => {
        const report = `证据：[example.test](${url})`;
        expect(insert(report, [citation(0, report.length)])).toBe(report);
    });
    it.each([`[来源](${url})`, `[来源](<${url}> "题名")`, `[含\\[括号\\]标题](${url})`])('recognizes an adjacent existing link: %s', link => {
        const report = `结论 ${link}`;
        expect(insert(report, [citation(0, 2)])).toBe(report);
    });
    it('recognizes balanced URL parentheses without changing the original link', () => {
        const report = '[paper](https://example.test/paper_(one))';
        expect(insert(report, [citation(0, report.length, 'https://example.test/paper_(one)')])).toBe(report);
    });
    it('does not globally deduplicate the same source across independent claims', () => {
        const first = `第一条 [source](${url})`;
        const report = `${first}\n\n第二条。`;
        const result = insert(report, [citation(first.length + 2, report.length - 1)]);
        expect(result).toBe(`${first}\n\n第二条 [Full paper title](${url})。`);
    });
    it('retains different sources at the same range but deduplicates identical annotations', () => {
        const result = insert('结论。', [citation(0, 2), citation(0, 2, 'https://example.test/other'), citation(0, 2)]);
        expect(result.match(/\]\(https:\/\/example.test\/paper\)/g)).toHaveLength(1);
        expect(result).toContain('](https://example.test/other)');
    });
    it.each(['`[code](https://example.test/paper)`', '```md\n[code](https://example.test/paper)\n```', '![image](https://example.test/paper)', 'https://example.test/paper'])('does not mistake code, images or bare URLs for an existing citation: %s', existing => {
        const report = `${existing} 结论`;
        expect(insert(report, [citation(0, report.length)])).toBe(`${report} [Full paper title](${url})`);
    });
    it('uses original Unicode/whitespace positions for multiple and overlapping annotations', () => {
        const report = '\n\n😀甲。乙。';
        const result = insert(report, [citation(2, 5), citation(2, 7, 'https://example.test/other')]);
        expect(result).toBe(`\n\n😀甲 [Full paper title](${url})。乙 [Full paper title](https://example.test/other)。`);
    });
    it('rejects invalid positions and unsafe destinations while retaining report text', () => {
        expect(insert('正文', [citation(0, 200), citation(-1, 2), citation(0, 2, 'javascript:alert(1)')])).toBe('正文');
    });
    it('never splices a citation into the middle of an existing Markdown link, code span, or UTF-16 surrogate pair', () => {
        const report = '依据见 [参考](https://example.test/existing) 与 `code_span` 及 😀结束。';
        const insideLinkEnd = report.indexOf('existing') + 3;
        const insideCodeEnd = report.indexOf('span');
        const insideEmojiEnd = report.indexOf('😀') + 1;
        const result = insert(report, [
            citation(0, insideLinkEnd, 'https://example.test/other'),
            citation(0, insideLinkEnd, 'https://example.test/existing'),
            citation(0, insideCodeEnd, 'https://example.test/after-code'),
            citation(0, insideEmojiEnd, 'https://example.test/after-emoji'),
        ]);
        expect(result).toContain('[参考](https://example.test/existing) [Full paper title](https://example.test/other)');
        expect(result).not.toContain('exi [Full paper title]');
        expect(result.match(/https:\/\/example\.test\/existing/g)).toHaveLength(1);
        expect(result).toContain('`code_span` [Full paper title](https://example.test/after-code)');
        expect(result).toContain('😀 [Full paper title](https://example.test/after-emoji)结束。');
    });
    it('protects wikilinks and deduplicates same-position shifted citations', () => {
        const report = '关联见 [[C-知识库/1-领域/科学 (Science)]] 说明。';
        const insideWiki = report.indexOf('科学') + 1;
        const result = insert(report, [
            citation(0, insideWiki, 'https://example.test/one'),
            citation(2, insideWiki + 1, 'https://example.test/one'),
        ]);
        expect(result).toBe('关联见 [[C-知识库/1-领域/科学 (Science)]] [Full paper title](https://example.test/one) 说明。');
    });
    it('protects relative Markdown links and image URLs with balanced parentheses', () => {
        const relReport = '见 [相对](docs/file.md) 结束';
        const relInside = relReport.indexOf('file') + 2;
        expect(insert(relReport, [citation(0, relInside, 'https://example.test/new')]))
            .toBe('见 [相对](docs/file.md) [Full paper title](https://example.test/new) 结束');

        const imgReport = '见 ![图](https://example.test/a_(b)) 结束';
        const imgInside = imgReport.indexOf('a_(b)') + 4;
        expect(insert(imgReport, [citation(0, imgInside, 'https://example.test/new')]))
            .toBe('见 ![图](https://example.test/a_(b)) [Full paper title](https://example.test/new) 结束');
    });
    it('deduplicates Gemini UTF-8 byte-offset grounding citations in Chinese reports without splicing later sections', () => {
        const wikiUrl = 'https://example.test/wiki';
        const extraUrl = 'https://example.test/extra';
        const item1 = `1. 狭义与广义科学界定不准确（参见 [Wikipedia](${wikiUrl})）。`;
        const item2 = '2. 应用科学 (Applied Science) 的研究目标口径冲突。';
        const report = `${item1}\n\n${item2}`;
        const utf8ByteLen = (s: string) => new TextEncoder().encode(s).length;
        const parsed = parseGeminiGenerateResponse({
            candidates: [{
                content: { parts: [{ text: report }] },
                finishReason: 'STOP',
                groundingMetadata: {
                    groundingChunks: [
                        { web: { uri: wikiUrl, title: 'wikipedia.org' } },
                        { web: { uri: extraUrl, title: 'extra.org' } },
                    ],
                    groundingSupports: [
                        { segment: { startIndex: 0, endIndex: utf8ByteLen(item1) }, groundingChunkIndices: [0, 1] },
                    ],
                },
            }],
        });
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        const formatted = insert(parsed.value.content, parsed.value.citations);
        expect(formatted).toBe(`${item1} [extra.org](${extraUrl})\n\n${item2}`);
    });
});
