import { coded } from '../shared/errors.js';

export const TICKET = { type: 'string', description: 'Ticket id.' };
export const QUERY_IDX = {
    type: 'number',
    description: 'Which query of a multi-query ticket; default 0. Foldseek and multimer only. '
        + 'get_result_summary reports the ones a ticket has',
};
export const QUERY = { type: 'string', description: 'Structure as PDB or mmCIF text.' };
export function pathArg({ many = false } = {}) {
    const kind = many ? 'Names' : 'Name';
    const description = `${kind} read server-side from the shared imports directory.`;
    return many
        ? { type: 'array', minItems: 2, items: { type: 'string' }, description }
        : { type: 'string', description };
}

export const DATABASES = { type: 'array', items: { type: 'string' }, description: 'Paths from list_databases.' };
export const TAX_FILTER = {
    type: 'string',
    description: 'Taxon ids or scientific names; "!" negates after the first. '
               + 'e.g. "Bacteria,!Escherichia coli".',
};
export const EMAIL = { type: 'string', description: 'Optional notification address.' };
export const VALIDATE_ONLY = { type: 'boolean', description: 'Run every check and report; submit nothing.' };
export const NAME = { type: 'string', description: 'Selection name; default "default".' };
export const ACCESSION = {
    type: ['string', 'object'],
    description: 'An id, or {id, source, autoMotif}, fetched instead of passing text. ' +
                 'Set autoMotif: true to request a Q-BioLiP motif for a PDB id used by Folddisco.',
    properties: {
        id: { type: 'string' },
        source: { type: 'string', enum: ['PDB', 'AlphaFoldDB', 'BFVD'] },
        autoMotif: { type: 'boolean' },
    },
};

export function refuseForeign(args, foreign, tool) {
    const present = foreign.filter(field => args[field] !== undefined);
    if (present.length) {
        throw coded('INVALID_INPUT', `${present.join(', ')} is not a ${tool} argument`);
    }
}
