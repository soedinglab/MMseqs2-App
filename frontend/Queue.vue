<template>
<v-container grid-list-md fluid v-if="status != 'COMPLETE'" pa-2>
    <v-layout>
        <v-flex xs12 sm10>
            <panel>
                <template slot="header">
                    Job Status:&nbsp;
                    <strong v-if="status == 'PENDING'">Waiting for Worker</strong>
                    <strong v-else-if="status == 'RUNNING'">In Progress</strong>
                    <strong v-else>ERROR</strong>
                </template>

                <v-container grid-list-xs fluid slot="content">
                    <v-layout wrap>
                        <v-flex xs12 sm6 md4 aria-hidden="true" class="status-img">
                            <img v-if="status == 'PENDING'" src="./assets/marv-search_2x.png" srcset="./assets/marv-search_2x.png 2x, ./assets/marv-search_3x.png 3x" />
                            <img v-else-if="status == 'RUNNING'" src="./assets/marv-result_2x.png" srcset="./assets/marv-result_2x.png 2x, ./assets/marv-result_3x.png 3x" />
                            <div v-else-if="status == 'COMPLETE'"></div>
                            <img v-else src="./assets/marv-error_2x.png" srcset="./assets/marv-error_2x.png 2x, ./assets/marv-error_3x.png 3x" />
                        </v-flex>
                        <v-flex xs12 sm6 md8>
                            {{ error }}
                        </v-flex>
                    </v-layout>
                </v-container>
            </panel>
        </v-flex>
    </v-layout>
</v-container>
</template>

<script>
import { routeForTicket } from './lib/ticketRoute.js';
import { setJobType } from './lib/HistoryMixin';
import Panel from './Panel.vue';

export default {
    components: { Panel },
    data() {
        return {
            status: "PENDING",
            error: "",
        };
    },
    created() {
        this.fetchData();
    },
    beforeDestroy() {
        if (this.pollTimer) {
            clearTimeout(this.pollTimer);
            this.pollTimer = null;
        }
    },
    watch: {
        '$route': 'fetchData'
    },
    methods: {
        fetchData() {
            if (this.pollTimer) {
                clearTimeout(this.pollTimer);
                this.pollTimer = null;
            }
            const ticket = this.$route.params.ticket;
            if (typeof (ticket) === "undefined") {
                this.status = "ERROR";
                return;
            }

            this.$axios.get("api/ticket/" + ticket).then(
                (response) => {
                    if (this._isDestroyed || ticket !== this.$route.params.ticket) return;
                    const data = response.data;
                    this.status = data.status;
                    switch (this.status) {
                        case "UNKNOWN":
                            this.status = "FAILED";
                            this.error = "No record of this job submission exists.";
                            break;
                        case "ERROR":
                        case "FAILED":
                            this.status = "FAILED";
                            this.error = data.error || "Job failed. Please try again later.";
                            break;
                        case "COMPLETE":
                            this.$axios.get("api/ticket/type/" + ticket).then(
                            (response) => {
                                if (this._isDestroyed || ticket !== this.$route.params.ticket) return;
                                const type = response.data.type;
                                setJobType(ticket, type);
                                if (type === "index") {
                                    this.$router.replace({ name: 'preferences' });
                                    return;
                                }
                                // Route table lives in lib/ticketRoute.js, shared with
                                // History.vue. viaQueue means unmapped — redirecting back
                                // here would loop, so fail instead.
                                const route = routeForTicket(ticket, type);
                                if (route.viaQueue) {
                                    this.status = "FAILED";
                                    this.error = "Job failed. Please try again later.";
                                    return;
                                }
                                this.$router.replace({ name: route.name, params: route.params });
                            },
                            () => {
                                if (this._isDestroyed || ticket !== this.$route.params.ticket) return;
                                this.status = "FAILED";
                                this.error = "Could not query job type. Please try again later.";
                            })
                            break;
                        default:
                            this.error = "Please wait..."
                            this.pollTimer = setTimeout(() => this.fetchData(), 1000);
                            break;
                    }
                },
                () => {
                    if (this._isDestroyed || ticket !== this.$route.params.ticket) return;
                    this.status = "FAILED";
                    this.error = "Could not query job status. Please try again later.";
                }
            );
        }
    }
};
</script>

<style>
.status-img img {
    max-width: 100%;
}
</style>
