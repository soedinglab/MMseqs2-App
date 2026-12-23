export function compressRanges(columns) {
    const out = [];
    for (let i = 0; i < columns.length;) {
        let j = i;
        while (j + 1 < columns.length && columns[j + 1] === columns[j] + 1) j++;
        out.push(i === j ? String(columns[i]) : `${columns[i]}-${columns[j]}`);
        i = j + 1;
    }
    return out;
}

export function expandRanges(ranges) {
    const out = [];
    for (const item of ranges ?? []) {
        if (typeof item === 'number') { out.push(item); continue; }
        const text = String(item).trim();
        const dash = text.indexOf('-', 1);          // index 1: a leading '-' would be a negative
        if (dash === -1) {
            const n = Number(text);
            if (Number.isInteger(n)) out.push(n);
            continue;
        }
        const start = Number(text.slice(0, dash));
        const end = Number(text.slice(dash + 1));
        if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
        for (let c = Math.min(start, end); c <= Math.max(start, end); c++) out.push(c);
    }
    return [...new Set(out)].sort((a, b) => a - b);
}
