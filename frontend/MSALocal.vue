<template>
<Local
    title="FoldMason Results"
    @uploadData="handleUploadData"
    @downloadData="handleDownloadData"
>
    <template v-slot:default>
        <MSA
            v-if="entries.length > 0"
            :key="key"
            :entries="entries"
            :scores="scores"
            :statistics="statistics"
            :tree="tree"
        />
    </template>
</Local>
</template>

<script>
import { dateTime, download, freezeDeep, tryFixName } from './Utilities.js';
import { entryChainMap } from './lib/alignmentColumns.js';
import MSA from './MSA.vue';
import Local from './Local.vue';

export default {
    components: {
        MSA,
        Local
    },
    data() {
        return {
            entries: [],
            scores: [],
            statistics: {},
            key: "",
            tree: ""
        }
    },
    mounted() {
        document.onreadystatechange = () => {
            if (document.readyState == "complete") {
                let div = document.getElementById("data");
                if (!div) {
                    return null;
                }
                let data = JSON.parse(div.textContent);
                this.handleUploadData(data);
            }
        }
    },
    methods: {
        clearData() {
            this.key = "";
            this.entries = [];
            this.scores = [];
            this.statistics = {};
            this.tree = "";
        },
        handleUploadData(data) {
            this.clearData();
            this.key = dateTime();  // TODO better uid for uploaded data
            for (const entry of data.entries || []) {
                if (!entry || entry.offsets || Object.isFrozen(entry)) {
                    continue;
                }
                if (/-_-_-_/.test(entry.name)) {
                    entry.suffix = entry.name.split("-_-_-_")[1];
                }
                Object.assign(entry, entryChainMap(entry.aa, entry.suffix));
                entry.name = tryFixName(entry.name);
            }
            this.entries = freezeDeep(data.entries || []);
            this.scores = freezeDeep(data.scores || []);
            this.statistics = freezeDeep(data.statistics || {});
            this.tree = data.tree || "";
        },
        handleDownloadData() {
            if (!this.entries) {
                return;
            }
            download({
                entries: this.entries,
                scores: this.scores,
                statistics: this.statistics,
                tree: this.tree
            }, `FoldMason-${dateTime()}.json`);
        }
    }
}
</script>