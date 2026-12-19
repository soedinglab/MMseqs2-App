<template>
<div class="molstar-structure-panel">
    <div class="molstar-structure-wrapper" ref="structurepanel">
        <slot name="overlay" />
        <StructureViewerTooltip
            v-if="showTooltip || isFullscreen"
            attach=".molstar-structure-wrapper"
            :isFullscreen="isFullscreen"
        />
        <div v-if="molstarNotice" class="molstar-notice" role="status" aria-live="polite">
            {{ molstarNotice }}
        </div>
        <StructureViewerToolbar
            v-bind="toolbar"
            :isFullscreen="isFullscreen"
            :isSpinning="isSpinning"
            :disableMolstarButton="!canOpenMolstar"
            :molstarTabOpen="molstarTabOpen"
            :molstarBusy="molstarBusy"
            @makeImage="handleMakeImage"
            @makeCIF="handleMakeCIF"
            @openMolstar="handleOpenMolstar"
            @resetView="handleResetView"
            @toggleFullscreen="handleToggleFullscreen"
            @toggleSpin="handleToggleSpin"
            @toggleQuery="$emit('toggleQuery')"
            @toggleTarget="$emit('toggleTarget')"
            @toggleArrows="$emit('toggleArrows')"
            @toggle-structure-separation="$emit('toggle-structure-separation')"
        />
        <div class="molstar-structure-viewer" ref="viewport">
            <canvas class="molstar-structure-canvas" ref="canvas" aria-hidden="true"></canvas>
        </div>
    </div>
</div>
</template>

<script>
import { Color } from 'molstar/lib/mol-util/color';
import StructureViewerToolbar from '../StructureViewerToolbar.vue';
import StructureViewerTooltip from '../StructureViewerTooltip.vue';
import { applyViewerCanvasProps, captureViewportPng, createStructurePlugin, parseColor, setCanvasSpin } from './molstarViewer.js';
import { openOrSendToMolstar, subscribeMolstarTab } from './molstarChannel.js';

export default {
    name: 'MolstarStructureViewer',
    components: {
        StructureViewerToolbar,
        StructureViewerTooltip,
    },
    props: {
        scene: { type: Object, default: null },
        sceneInput: { type: Object, default: () => ({}) },
        toolbar: { type: Object, default: () => ({}) },
        bgColorLight: { type: String, default: 'white' },
        bgColorDark: { type: String, default: '#1E1E1E' },
        showTooltip: { type: Boolean, default: true },
    },
    data: () => ({
        isFullscreen: false,
        isSpinning: true,
        molstarTabOpen: false,
        molstarBusy: false,
        molstarNotice: '',
    }),
    beforeCreate() {
        this.plugin = null;
        this.canvas = null;
        this.sceneState = {};
        this.clickSubscription = null;
        this.hoverSubscription = null;
        this.initPromise = null;
        this.updateQueue = Promise.resolve();
        this.resizeObserver = null;
        this.unsubscribeMolstar = null;
        this.molstarNoticeTimer = null;
        this.isDisposed = false;
        this.isDisposing = false;
    },
    computed: {
        bgColor() {
            return this.$vuetify.theme.dark ? this.bgColorDark : this.bgColorLight;
        },
        canOpenMolstar() {
            return !__LOCAL__
                && !__ELECTRON__
                && __APP__ !== 'mmseqs'
                && typeof BroadcastChannel !== 'undefined'
                && Boolean(this.scene?.exportEntries);
        },
    },
    watch: {
        bgColor(value) {
            this.setBackground(value);
        },
        isSpinning(value) {
            this.setSpin(value);
        },
        sceneInput: {
            async handler(next, previous) {
                await this.runSceneUpdate(next, previous);
            },
        },
    },
    async mounted() {
        window.addEventListener('resize', this.handleResize, { passive: true });
        document.addEventListener('fullscreenchange', this.handleFullscreenChange);
        if (this.canOpenMolstar) {
            this.unsubscribeMolstar = subscribeMolstarTab((open) => {
                this.molstarTabOpen = open;
            });
        }
        this.initPromise = this.initialisePlugin();
        await this.initPromise;
        if (this.isDisposed) return;
        this.bindSceneEvents();
        if (typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver(() => this.handleResize());
            this.resizeObserver.observe(this.$refs.structurepanel);
        }
        await this.runSceneUpdate(this.sceneInput, null);
    },
    beforeDestroy() {
        this.disposeViewer();
    },
    methods: {
        async disposeViewer() {
            if (this.isDisposing || this.isDisposed) return;
            this.isDisposing = true;
            this.isDisposed = true;

            if (document.fullscreenElement === this.$refs.structurepanel && document.exitFullscreen) {
                document.exitFullscreen();
            }

            window.removeEventListener('resize', this.handleResize);
            document.removeEventListener('fullscreenchange', this.handleFullscreenChange);
            this.unsubscribeMolstar?.();
            this.unsubscribeMolstar = null;
            if (this.molstarNoticeTimer) {
                clearTimeout(this.molstarNoticeTimer);
                this.molstarNoticeTimer = null;
            }
            this.resizeObserver?.disconnect();
            this.resizeObserver = null;
            this.clickSubscription?.unsubscribe();
            this.clickSubscription = null;
            this.hoverSubscription?.unsubscribe();
            this.hoverSubscription = null;

            if (this.initPromise) {
                try {
                    await this.initPromise;
                } catch (e) {
                    // Initialization may fail if the component is destroyed mid-mount.
                }
            }

            if (this.canvas) {
                this.canvas.removeEventListener('pointerdown', this.handlePointerInteraction);
                this.canvas.removeEventListener('wheel', this.handlePointerInteraction);
            }

            try {
                await this.updateQueue;
            } catch (e) {
                // If teardown races an update, disposal should still complete.
            }

            const plugin = this.plugin;
            this.plugin = null;
            if (plugin) {
                try {
                    if (this.scene?.dispose) {
                        await this.scene.dispose(plugin, this.sceneState);
                    } else {
                        await plugin.clear();
                    }
                } catch (e) {
                    // The plugin state may already be partially disposed during teardown.
                }
                plugin.dispose();
            }

            this.sceneState = {};
            this.canvas = null;
            this.isDisposing = false;
        },
        runSceneUpdate(next, previous) {
            if (this.isDisposed || this.isDisposing || !this.plugin || !this.scene?.update) {
                return Promise.resolve();
            }

            this.updateQueue = this.updateQueue
                .catch(() => {})
                .then(async () => {
                    if (this.isDisposed || this.isDisposing || !this.plugin) return;
                    const change = this.scene.diffInput
                        ? this.scene.diffInput(previous, next)
                        : null;
                    if (this.scene?.canvasProps) {
                        applyViewerCanvasProps(this.plugin, this.scene.canvasProps(next, this.sceneState) || {});
                    }
                    await this.scene.update(this.plugin, this.sceneState, next, previous, change);
                    this.$emit('sceneState', this.sceneState);
                })
                .catch((e) => {
                    if (!this.isDisposed && !this.isDisposing) throw e;
                });

            return this.updateQueue;
        },
        async initialisePlugin() {
            await this.$nextTick();
            if (this.isDisposed || !this.$refs.canvas || !this.$refs.viewport) return;
            this.canvas = this.$refs.canvas;
            const rect = this.$refs.viewport.getBoundingClientRect();
            this.canvas.width = Math.max(1, Math.floor(rect.width));
            this.canvas.height = Math.max(1, Math.floor(rect.height));
            this.canvas.addEventListener('pointerdown', this.handlePointerInteraction, { passive: true });
            this.canvas.addEventListener('wheel', this.handlePointerInteraction, { passive: true });

            const plugin = await createStructurePlugin(this.canvas, this.$refs.viewport, {
                renderer: {
                    highlightColor: Color(0xff40ff),
                    highlightStrength: 0.5,
                    selectColor: Color(0x00ffff),
                    selectStrength: 0.65,
                },
                marking: {
                    highlightEdgeColor: Color(0xff40ff),
                    highlightEdgeStrength: 0.85,
                    selectEdgeColor: Color(0x00ffff),
                    selectEdgeStrength: 0.85,
                },
            });
            if (this.isDisposed) {
                plugin.dispose();
                return;
            }
            this.plugin = plugin;

            this.setBackground(this.bgColor);
            this.setSpin(this.isSpinning);
            this.handleResize();
        },
        bindSceneEvents() {
            if (this.scene?.onClick && this.plugin?.behaviors?.interaction?.click) {
                this.clickSubscription = this.plugin.behaviors.interaction.click.subscribe((event) => {
                    const sceneEvent = this.scene.onClick(
                        this.plugin,
                        this.sceneState,
                        this.sceneInput,
                        event,
                    );
                    if (sceneEvent) {
                        this.$emit('sceneEvent', sceneEvent);
                    }
                });
            }

            if (this.scene?.onHover && this.plugin?.behaviors?.interaction?.hover) {
                this.hoverSubscription = this.plugin.behaviors.interaction.hover.subscribe((event) => {
                    const sceneEvent = this.scene.onHover(
                        this.plugin,
                        this.sceneState,
                        this.sceneInput,
                        event,
                    );
                    if (sceneEvent) {
                        this.$emit('sceneEvent', sceneEvent);
                    }
                });
            }
        },
        setBackground(color) {
            if (!this.plugin?.canvas3d) return;
            const renderer = this.plugin.canvas3d.props.renderer;
            this.plugin.canvas3d.setProps({
                renderer: {
                    ...renderer,
                    backgroundColor: parseColor(color),
                },
            });
        },
        setSpin(enabled) {
            setCanvasSpin(this.plugin, enabled);
        },
        handleResize() {
            if (this.plugin?.handleResize) {
                this.plugin.handleResize();
            } else {
                this.plugin?.canvas3d?.handleResize();
            }
        },
        handleFullscreenChange() {
            this.isFullscreen = document.fullscreenElement === this.$refs.structurepanel;
            this.$emit('fullscreenChange', this.isFullscreen);
            this.$nextTick(this.handleResize);
        },
        handleToggleFullscreen() {
            const target = this.$refs.structurepanel;
            if (!document.fullscreenElement && target?.requestFullscreen) {
                target.requestFullscreen();
            } else if (document.fullscreenElement && document.exitFullscreen) {
                document.exitFullscreen();
            }
        },
        handleToggleSpin() {
            this.isSpinning = !this.isSpinning;
        },
        handlePointerInteraction() {
            if (this.isSpinning) {
                this.isSpinning = false;
            }
        },
        handleResetView() {
            if (this.scene?.resetView) {
                this.scene.resetView(this.plugin, this.sceneState, this.sceneInput);
                return;
            }
            this.plugin?.managers?.camera?.reset();
        },
        async handleMakeImage() {
            const wasSpinning = this.isSpinning;
            this.isSpinning = false;

            let blob = null;
            try {
                blob = await captureViewportPng(this.plugin, (screenshot, previousValues, previousCropParams) => {
                    screenshot.behaviors.values.next({
                        ...previousValues,
                        transparent: true,
                        format: { name: 'png', params: {} },
                        resolution: this.isFullscreen
                            ? { name: 'full-hd', params: {} }
                            : { name: 'ultra-hd', params: {} },
                        axes: { name: 'off', params: {} },
                    });
                    screenshot.behaviors.cropParams.next({
                        ...previousCropParams,
                        auto: true,
                        relativePadding: 0.04,
                    });
                    screenshot.resetCrop();
                }, 'Generate Image');
            } finally {
                this.isSpinning = wasSpinning;
            }

            if (blob) {
                this.$emit('makeImage', blob);
            }
        },
        async handleMakeCIF() {
            const cif = await this.scene?.makeCIF?.(this.plugin, this.sceneState, this.sceneInput);
            this.$emit('makeCIF', cif);
        },
        showMolstarNotice(message) {
            this.molstarNotice = message;
            clearTimeout(this.molstarNoticeTimer);
            this.molstarNoticeTimer = setTimeout(() => { this.molstarNotice = ''; }, 2400);
        },
        async handleOpenMolstar() {
            if (this.molstarBusy || !this.plugin || !this.canOpenMolstar) return;
            this.molstarBusy = true;
            try {
                const result = await openOrSendToMolstar(
                    () => this.scene.exportEntries(this.plugin, this.sceneState, this.sceneInput),
                    { dark: this.$vuetify.theme.dark, appName: __TITLE__ },
                );
                if (this.isDisposed) return;
                if (!result.ok) {
                    if (result.reason === 'popup-blocked') {
                        this.showMolstarNotice('Popup blocked — allow popups to open Mol*');
                    } else if (result.reason !== 'empty') {
                        this.showMolstarNotice('Could not send structure to Mol* tab');
                    }
                } else if (!result.openedNewTab) {
                    if (result.added > 0) {
                        this.showMolstarNotice(result.added === 1 ? 'Added to Mol* tab' : `Added ${result.added} structures to Mol* tab`);
                    } else if (result.skipped > 0) {
                        this.showMolstarNotice('Already in Mol* tab');
                    }
                }
            } finally {
                if (!this.isDisposed) this.molstarBusy = false;
            }
        },
    },
};
</script>

<style scoped>
.molstar-structure-panel {
    position: relative;
    width: 100%;
    height: 100%;
    min-height: 0;
    overflow: hidden;
    contain: layout paint;
}

.molstar-structure-wrapper {
    position: relative;
    width: 100%;
    height: 100%;
    min-height: 0;
    overflow: hidden;
}

.molstar-structure-viewer {
    position: relative;
    width: 100%;
    height: 100%;
    max-height: 100%;
    overflow: hidden;
    line-height: 0;
}

.molstar-structure-canvas {
    display: block;
    width: 100% !important;
    height: 100% !important;
    border-radius: 2px;
}

.molstar-notice {
    position: absolute;
    left: 50%;
    bottom: 34px;
    transform: translateX(-50%);
    background: rgba(24, 24, 28, 0.85);
    color: #fff;
    padding: 4px 12px;
    border-radius: 999px;
    font-size: 12px;
    line-height: 1.4;
    pointer-events: none;
    white-space: nowrap;
    z-index: 3;
}
</style>
