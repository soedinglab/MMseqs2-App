// Analyses a companion plugin offers for exported results, read from its catalog
// (MARV_ANALYSIS_CATALOG) and suggested with each export.

import fs from 'node:fs';
import path from 'node:path';

export const CATALOG_SCHEMA = 'marv-api/analysis-catalog@1';

const PLACEHOLDERS = ['{cli}', '{group}', '{subcommand}', '{artifact}'];
const RESULT_KINDS = [
    ['searches', ['foldseek', 'multimer']],
    ['motif searches', ['folddisco']],
    ['alignments', ['foldmason']],
];

const isText = value => typeof value === 'string' && value.length > 0;
const isTextList = value => Array.isArray(value) && value.every(isText);

function catalogProblem(catalog) {
    if (catalog?.schema !== CATALOG_SCHEMA) return `schema is not ${CATALOG_SCHEMA}`;
    if (!isText(catalog.plugin)) return 'plugin is missing';
    if (!isText(catalog.cli) || path.isAbsolute(catalog.cli)) return 'cli is not a plugin-relative path';
    if (!isText(catalog.invocation) || !PLACEHOLDERS.every(p => catalog.invocation.includes(p))) {
        return `invocation must hold ${PLACEHOLDERS.join(', ')}`;
    }
    if (!Array.isArray(catalog.subcommands) || catalog.subcommands.length === 0) return 'no subcommands';
    for (const entry of catalog.subcommands) {
        if (!/^[a-z]+\/[a-z-]+$/.test(entry?.name ?? '')) return `subcommand name ${JSON.stringify(entry?.name)}`;
        if (!isText(entry.summary) || !isText(entry.skill)) return `${entry.name}: summary or skill is missing`;
        if (!isTextList(entry.tools) || !isTextList(entry.roles) || !isTextList(entry.needs)) {
            return `${entry.name}: tools, roles and needs must be lists of names`;
        }
    }
    return null;
}

// A path inside the shared folder, with forward slashes; null for anything that leaves it.
function insideShared(value) {
    const posix = path.posix.normalize(value.replaceAll('\\', '/'));
    return path.posix.isAbsolute(posix) || posix === '..' || posix.startsWith('../') ? null : posix;
}

/**
 * The catalog with the CLI's path on this machine and the path of its copy inside the shared folder,
 * or null when no catalog is configured or it is unusable.
 */
export function loadAnalysis({ catalogPath = null, cli = null, sharedCli = null } = {}, onWarning = null) {
    if (!catalogPath) return null;
    let catalog;
    try {
        catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    } catch (err) {
        onWarning?.(`analysis catalog ${catalogPath} cannot be read (${err.code ?? err.message}); ` +
                    'exports suggest no analysis');
        return null;
    }
    const problem = catalogProblem(catalog);
    if (problem) {
        onWarning?.(`analysis catalog ${catalogPath} is not usable (${problem}); exports suggest no analysis`);
        return null;
    }
    const inShared = sharedCli ? insideShared(sharedCli) : null;
    if (sharedCli && !inShared) {
        onWarning?.(`analysis CLI copy ${sharedCli} is not a path inside the shared folder; it is ignored`);
    }
    return { catalog, cli: cli ? path.resolve(cli) : null, sharedCli: inShared };
}

const groupOf = name => name.slice(0, name.indexOf('/'));
const subcommandOf = name => name.slice(name.indexOf('/') + 1);
const unique = values => [...new Set(values)];

/** Names of the subcommands that read results of this tool. */
export function analysesFor(analysis, tool) {
    return analysis.catalog.subcommands.filter(entry => entry.tools.includes(tool)).map(entry => entry.name);
}

/** `hit/* for searches, folddisco/* for motif searches, msa/* for alignments`, from the catalog. */
export function analysisGroups(analysis) {
    return RESULT_KINDS
        .map(([kind, tools]) => {
            const groups = unique(analysis.catalog.subcommands
                .filter(entry => entry.tools.some(tool => tools.includes(tool)))
                .map(entry => `${groupOf(entry.name)}/*`));
            return groups.length ? `${groups.join(' and ')} for ${kind}` : null;
        })
        .filter(Boolean)
        .join(', ');
}

const SHELL_SAFE = /^[\w@%+=:,./-]+$/;
const shellWord = value => (SHELL_SAFE.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`);

/**
 * The subcommands that fit an export, judged by its tool and the roles its files carry, with a
 * command for the first that needs no further flag. Paths are filled in only when the caller runs
 * on this machine with the CLI's path known. Elsewhere the command runs the CLI's copy in the shared
 * folder while that copy exists, and otherwise names the plugin's CLI; the shared folder stays a
 * placeholder in both.
 */
export function exportAnalysis(analysis, descriptor, { sharedDir = null, local = false } = {}) {
    if (!descriptor.pathFromMount) return null;
    const present = new Set(descriptor.files.map(file => file.role));
    const fits = analysis.catalog.subcommands.filter(entry =>
        entry.tools.includes(descriptor.tool) && entry.roles.every(role => present.has(role)));
    if (fits.length === 0) return null;

    const { catalog } = analysis;
    const concrete = local && analysis.cli && sharedDir;
    const shared = !concrete && analysis.sharedCli && sharedDir
        && fs.existsSync(path.join(sharedDir, analysis.sharedCli)) ? analysis.sharedCli : null;
    const start = fits.find(entry => entry.needs.length === 0) ?? fits[0];
    const values = {
        '{cli}': concrete ? shellWord(analysis.cli)
            : shared ? `<shared-root>/${shared}` : `<${catalog.plugin}>/${catalog.cli}`,
        '{group}': groupOf(start.name),
        '{subcommand}': subcommandOf(start.name),
        '{artifact}': concrete
            ? shellWord(path.join(sharedDir, descriptor.pathFromMount))
            : `<shared-root>/${descriptor.pathFromMount}`,
    };
    const command = PLACEHOLDERS.reduce((text, key) => text.replaceAll(key, values[key]), catalog.invocation);

    return {
        inputFor: unique(fits.map(entry => `${groupOf(entry.name)}/*`)).join(', '),
        command,
        subcommands: fits.map(entry => ({
            name: entry.name,
            summary: entry.summary,
            skill: `${catalog.plugin}:${entry.skill}`,
            ...(entry.needs.length ? { needs: entry.needs } : {}),
        })),
        note: concrete
            ? 'Run the command, or the same with another subcommand listed here; the CLI reads the whole ' +
              'artifact directory and refuses an incomplete one. Each skill explains its subcommands.'
            : shared
                ? 'The CLI has a copy in the shared folder beside this export: run the command in a shell ' +
                  'that mounts that folder, with <shared-root> as that shell sees it (get_shared_dir names ' +
                  'the folder), so nothing needs staging. Each skill explains its subcommands.'
                : `The CLI ships with the ${catalog.plugin} plugin: load the skill listed for a subcommand to ` +
              'find it, and stage this artifact first where the plugin runs elsewhere (cloud Cowork), as ' +
              'that skill describes; <shared-root> is the folder holding the staged exports/.',
    };
}

/** Server instructions that point at the plugin's analyses. */
export function analysisInstructions(analysis) {
    const { plugin, subcommands } = analysis.catalog;
    const byGroup = new Map();
    for (const { name } of subcommands) {
        byGroup.set(groupOf(name), [...(byGroup.get(groupOf(name)) ?? []), subcommandOf(name)]);
    }
    const names = [...byGroup]
        .map(([group, list]) => (list.length === 1 ? `${group}/${list[0]}` : `${group}/{${list.join(',')}}`))
        .join(', ');
    return [
        'Marv API runs Foldseek, Multimer, FoldDisco and FoldMason jobs on a Foldseek Search Server.',
        'Answer from get_result_summary when its facts suffice.',
        'For anything that needs every row, column or taxonomy node, call export_result and analyze the',
        `export with the ${plugin} analysis CLI instead of parsing the files yourself; its subcommands are`,
        `${names}.`,
        "export_result's `analysis` lists the subcommands that fit the result, a command to start from,",
        `and the ${plugin} skill that explains each one.`,
    ].join(' ');
}
