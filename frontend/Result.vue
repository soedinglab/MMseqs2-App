<template>
    <ResultView
        :ticket="ticket"
        :error="error"
        :hits="hits"
        :selectedDatabases="selectedDatabases"
        :tableMode="tableMode"
        :selectedTaxId="selectedTaxId"
        :searchType="searchType"
    />
</template>

<script>
import { download, parseResults, freezeDeep, dateTime } from './Utilities.js';
import ResultMixin from './ResultMixin.vue';
import ResultView from './ResultView.vue';

function pdb2ca(pdb) {
    let ca = "";
    for (const line of pdb.split('\n')) {
        if (line.startsWith("ATOM") && line.slice(12, 16).trim() === "CA") {
            const xyz = line.slice(30, 54).trim().split(/\s+/).join(',');
            ca += (ca === "") ? xyz : `,${xyz}`;
        }
    }
    return ca;
}

export default {
    name: 'Result',
    tool: __APP__,
    components: { ResultView },
    mixins: [ResultMixin],
    mounted() {
        this.$root.$on('downloadJSON', () => {
            if (this.ticket.startsWith('user-')) {
                if (this.$root.userData) {
                    download(this.$root.userData, `Foldseek_${dateTime()}.json`);
                }
            } else {
                this.fetchAllData();
            }
        })
        if (this.hits) {
            return;
        }
        this.fetchData();
    },
    destroyed () {
        this.$root.$off('downloadJSON');
    },
    data() {
        return {
            selectedTaxId: null,
            searchType: "",
        }
    },
    watch: {
        '$route': function(to, from) {
            if (from.path != to.path) {
                this.fetchData();
            }
        },
    },
    methods: {
        resetProperties() {
            this.ticket = this.$route.params.ticket;
            this.error = "";
            this.hits = null;
            this.selectedDatabases = 0;
            this.tableMode = 0;
            this.selectedTaxId = 0;
            this.searchType = "";
            this.$nextTick(() => {
                this.selectedTaxId = null;
            });
        },
        async fetchData() {
            this.resetProperties();
            const reqId = (this.fetchReqId = (this.fetchReqId || 0) + 1);
            try {
                let hits;
                if (this.ticket.startsWith('user-')) {
                    let localData = this.$root.userData;
                    hits = localData[this.$route.params.entry];
                } else {
                    this.$root.userData = null;
                    const response = await this.$axios.get("api/result/" + this.ticket + '/' + this.$route.params.entry + '?format=brief');
                    if (reqId !== this.fetchReqId || this._isDestroyed) return;
                    const data = response.data;
                    this.searchType = data.type;
                    if (data.alignments == null || data.alignments.length > 0) {
                        hits = parseResults(data);
                    } else {
                        throw new Error("No hits found");
                    }
                }
                if (reqId !== this.fetchReqId || this._isDestroyed) return;
                this.setColorScheme(hits);
                this.hits = freezeDeep(hits);
            } catch {
                if (reqId !== this.fetchReqId || this._isDestroyed) return;
                this.error = "Failed";
                this.hits = null;
            }
        },
        async fetchResult(page) {
            const url = `api/result/${this.ticket}/${page}`;
            // console.log("fetching result url", url)
            try {
                const response = await this.$axios.get(url);
                return parseResults(response.data);
            } catch {
                // console.log("result fetch error")
            }
        },
        async fetchAllData() {
            let page = 0;
            let limit = 7;
            let allData = [];
            
            const hitQuery = await this.$axios.get(`api/result/${this.ticket}/query`);
            const queryPdb = JSON.stringify(hitQuery.data);
            const queryCa = pdb2ca(hitQuery.data);

            // List of queries [{ id, name, set }]
            // Generate Promises to retrieve query PDB/results, convert PDB -> qCa string, return data
            let getQueryPromises = async (queries) => {
                const promises = queries.map(async query => {
                    const hitResponse = await this.$axios.get(`api/result/${this.ticket}/${query.id}`);
                    const data = parseResults(hitResponse.data);
                    if (data.queries && data.queries.length > 0) {
                        data.queries[0].pdb = queryPdb;
                        data.queries[0].qCa = queryCa;
                        data.query = data.queries[0];
                    }
                    return data;
                });
                return Promise.all(promises);
            }

            // Fetch all possible queries, retrieve data for each
            // Recurses around query limit
            let getFn = async () => {
                const queryResponse = await this.$axios.get(`api/result/queries/${this.ticket}/${limit}/${page}`);
                const result = await getQueryPromises(queryResponse.data.lookup);
                allData.push(...result);
                if (queryResponse.data.hasNext) {
                    page++;
                    await getFn();
                }
            } 
            
            await getFn();
            download(allData, `Foldseek_${dateTime()}.json`);
        }
    }
};
</script>