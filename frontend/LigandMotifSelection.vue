<template>
    <modal-dialog
        v-model="inSelection"
        :icon="$MDI.Motif"
        :disabled="disabled"
        tooltip="Find motifs based on ligand proximity"
    >
        <template v-slot:title>
            Select Ligand-Based Motif
        </template>

        <template v-slot:toolbar-extra>
            <v-icon @click="inSelection = false">{{ $MDI.CloseCircle }}</v-icon>
        </template>

        <template v-slot:text>
            <div class="d-flex align-center mb-4">
                <span class="mr-4">Neighbor cutoff (Å)</span>
                <v-slider
                    v-model="cutoff"
                    :min="2.0"
                    :max="8.0"
                    :step="0.5"
                    :disabled="!hasLigands"
                    thumb-label="always"
                    hide-details
                ></v-slider>
            </div>

            <v-progress-circular
                v-if="loading"
                indeterminate
                color="primary"
                class="d-block mx-auto my-4"
            ></v-progress-circular>

            <div v-else-if="ligandMotifs.length === 0" class="text-center my-4">
                {{ hasLigands ? 'No polymer residues within the selected cutoff.' : 'No ligands found in the structure.' }}
            </div>

            <v-list v-else dense class="ligand-motif-list">
                <v-list-item
                    v-for="item in ligandMotifs"
                    :key="item.ligand"
                    @click="selectMotif(item.motifString)"
                    class="motif-item"
                >
                    <v-list-item-content>
                        <v-list-item-title>
                            <strong>Ligand:</strong> {{ item.ligand }}
                        </v-list-item-title>
                        <v-list-item-subtitle>
                           <strong>Neighbors ({{ item.neighbors.length }}):</strong> {{ item.neighbors.join(', ') }}
                        </v-list-item-subtitle>
                    </v-list-item-content>
                </v-list-item>
            </v-list>
        </template>
    </modal-dialog>
</template>

<script>
import ModalDialog from "./ModalDialog.vue";
import { splitAlphaNum } from "./Utilities";

function sortResidueStrings(a, b) {
    const [chainA, posA, _] = splitAlphaNum(a);
    const [chainB, posB, _1] = splitAlphaNum(b);
    if (chainA < chainB) return -1;
    if (chainA > chainB) return 1;
    return (posA - 0) - (posB - 0);
}

function distanceSq(a, b) {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const dz = a.z - b.z;
    return dx * dx + dy * dy + dz * dz;
}

function unquoteCifString(val = "") {
    if (typeof val !== "string" || val === "") {
        return val;
    }

    // semicolon value
    if (val.startsWith(";\n") || val === ";") {
        return val.replace(/^;\n?/, "").replace(/\n;?\s*$/, "");
    }

    const first = val[0];
    const last  = val[val.length - 1];

    if ((first === "'" || first === '"') && first === last) {
        let inner = val.slice(1, -1);
        // replace doubled quote with single quote
        const doubled = first + first;
        inner = inner.split(doubled).join(first);
        return inner;
    }

    return val;
}

function getNonPolyIdNameLookup(cif) {
    const np = cif?.pdbx_entity_nonpoly;
    if (!np || !Array.isArray(np.comp_id) || !Array.isArray(np.name)) {
        return {};
    }

    const ids   = np.comp_id;
    const names = np.name;
    const n = Math.min(ids.length, names.length);

    const out = {};
    for (let i = 0; i < n; i++) {
        const id = ids[i];
        if (id != null && id !== "") {
            out[id] = unquoteCifString(names[i]);
        }
    }
    return out;
}


export default {
    name: "LigandMotifSelection",
    components: {
        ModalDialog,
    },
    props: {
        value: {
            type: String,
            default: '',
        },
        disabled: {
            type: Boolean,
            default: false,
        },
        queryStructure: {
            type: Object,
            required: false,
        },
    },
    data() {
        return {
            inSelection: false,
            loading: false,
            cutoff: 3.5, // Angstrom
            hasLigands: false,
            ligandMotifs: [], // { ligand: string, neighbors: string[], motifString: string }
        };
    },
    watch: {
        inSelection(isOpening) {
            if (isOpening) {
                this.calculateMotifs();
            }
        },
        queryStructure() {
            if (this.inSelection) {
                this.calculateMotifs();
            }
        },
        cutoff() {
             if (this.inSelection) {
                if (this.debounceTimer) clearTimeout(this.debounceTimer);
                this.debounceTimer = setTimeout(() => {
                    this.calculateMotifs();
                }, 200);
            }
        }
    },
    methods: {
        async calculateMotifs() {
            if (!this.queryStructure) {
                this.hasLigands = false;
                this.ligandMotifs = [];
                return;
            }

            this.loading = true;
            const structure = this.queryStructure;
            const foundMotifs = [];
            const nameLookup = getNonPolyIdNameLookup(structure.extraData?.cif);
            const cutoffSq = this.cutoff * this.cutoff;
            const polymerResidues = (structure.residues || []).filter(r => r.isPolymer());
            let hasLigands = false;

            try {
                structure.eachResidue(res => {
                    if (res.isPolymer() || res.isWater()) return;
                    hasLigands = true;

                    const chain = res.chainname || "_";
                    const ligID = res.resname in nameLookup
                        ? `${res.resname} ${nameLookup[res.resname]} ${chain}${res.resno}`
                        : `${res.resname} ${chain}${res.resno}`;

                    const neighborResidues = new Set();
                    const ligAtoms = res.atoms || [];
                    for (const neighborRes of polymerResidues) {
                        const key = `${neighborRes.chainname}${neighborRes.resno}`;
                        if (neighborResidues.has(key)) {
                            continue;
                        }
                        const atoms = neighborRes.atoms || [];
                        let found = false;
                        for (let i = 0; i < ligAtoms.length && !found; i++) {
                            const ligAtom = ligAtoms[i];
                            for (let j = 0; j < atoms.length; j++) {
                                if (distanceSq(atoms[j], ligAtom) <= cutoffSq) {
                                    neighborResidues.add(key);
                                    found = true;
                                    break;
                                }
                            }
                        }
                    }

                    const neighborsArray = Array.from(neighborResidues).sort(sortResidueStrings);

                    if (neighborsArray.length > 0) {
                        foundMotifs.push({
                            ligand: ligID,
                            neighbors: neighborsArray,
                            motifString: neighborsArray.join(','),
                        });
                    }
                });
            } catch (error) {
                console.error("Error calculating ligand motifs:", error);
            } finally {
                this.hasLigands = hasLigands;
                this.ligandMotifs = foundMotifs.sort((a,b) => a.ligand.localeCompare(b.ligand));
                this.loading = false;
            }
        },
        selectMotif(motifString) {
            this.$emit('input', motifString);
            this.inSelection = false;
        }
    }
}
</script>

<style scoped>
.ligand-motif-list {
    max-height: 400px;
    overflow-y: auto;
}

.motif-item {
    cursor: pointer;
    border-bottom: 1px solid rgba(128, 128, 128, 0.2);
}

.motif-item:hover {
    background-color: rgba(128, 128, 128, 0.1);
}

.motif-item .v-list-item__subtitle {
    white-space: normal;
    overflow: hidden;
}
</style>
