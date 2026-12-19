<template>
<v-tooltip open-delay="300" bottom nudge-left="54" background-color="transparent">
    <template v-slot:activator="{ on }">
        <v-icon v-on="on" style="position: absolute; z-index: 2; top: 20px; right: 16px;">{{ $MDI.HelpCircleOutline }}</v-icon>
    </template>
    <span>
        <dl class="tree-tooltip-list">
            <dt class="tree-tooltip-icon">
                <svg v-bind="mouseSvgProps">
                    <title>Left click</title>
                    <path d="M25.6 5.8a5 5 0 0 0-5-4.8h-9.1a5 5 0 0 0-5.1 4.8v20.4a5 5 0 0 0 5 4.8h9.1a5 5 0 0 0 5.1-4.8V5.8Zm-1 9.5v10.9a4 4 0 0 1-4 3.8h-9.1a4 4 0 0 1-4-3.8V15.3h17ZM15.5 2v12.3h-8V5.8a4 4 0 0 1 4-3.8h4Zm1 0h4a4 4 0 0 1 4 3.8v8.5h-8V2Z"/>
                    <path d="M15.5 2v12.3h-8V5.8a4 4 0 0 1 4-3.8h4Z" style="fill:red"/>
                    <path d="M14.6 4h2.8v8h-2.8z"/>
                </svg>
            </dt>
            <dd>
                <span class="tree-tooltip-swatch" :style="{ backgroundColor: selectionColor }"></span>Toggle
            </dd>
            <dt class="tree-tooltip-icon">
                <span class="tree-tooltip-key">{{ altKeyLabel }}</span>
                <span class="tree-tooltip-plus">+</span>
                <svg v-bind="mouseSvgProps">
                    <title>{{ altKeyLabel }} + Left click</title>
                    <path d="M25.6 5.8a5 5 0 0 0-5-4.8h-9.1a5 5 0 0 0-5.1 4.8v20.4a5 5 0 0 0 5 4.8h9.1a5 5 0 0 0 5.1-4.8V5.8Zm-1 9.5v10.9a4 4 0 0 1-4 3.8h-9.1a4 4 0 0 1-4-3.8V15.3h17ZM15.5 2v12.3h-8V5.8a4 4 0 0 1 4-3.8h4Zm1 0h4a4 4 0 0 1 4 3.8v8.5h-8V2Z"/>
                    <path d="M15.5 2v12.3h-8V5.8a4 4 0 0 1 4-3.8h4Z" style="fill:red"/>
                    <path d="M14.6 4h2.8v8h-2.8z"/>
                </svg>
            </dt>
            <dd>
                <span class="tree-tooltip-swatch" :style="{ backgroundColor: referenceColor }"></span>Reference
            </dd>
        </dl>
        <div class="tree-tooltip-hint">Click leaf names<br>Click reference to clear</div>
    </span>
</v-tooltip>
</template>

<script>
export default {
    props: {
        referenceColor: { type: String, default: "#1E88E5" },
        selectionColor: { type: String, default: "#E6AC00" },
    },
    computed: {
        altKeyLabel() {
            if (typeof navigator === 'undefined') return 'Alt';
            const platform = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '';
            return /mac|iphone|ipad|ipod/i.test(platform) ? 'Opt' : 'Alt';
        },
        mouseSvgProps() {
            return {
                xmlns: "http://www.w3.org/2000/svg",
                'xml:space': "preserve",
                width: "32",
                height: "32",
                style: "fill-rule: evenodd; clip-rule: evenodd; stroke-linejoin: round; stroke-miterlimit: 2; display: block;",
                viewBox: "0 0 32 32",
            };
        },
    },
};
</script>

<style scoped>
.tree-tooltip-list {
    text-align: center;
    margin: 0;
}
.tree-tooltip-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    margin-top: 6px;
}
.tree-tooltip-list dt:first-child {
    margin-top: 2px;
}
.tree-tooltip-list dd {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    margin: 2px 0 4px;
    white-space: nowrap;
}
.tree-tooltip-key {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 30px;
    height: 24px;
    padding: 0 6px;
    border: 1.5px solid #000;
    border-bottom-width: 3px;
    border-radius: 5px;
    font-size: 12px;
    font-weight: 600;
    line-height: 1;
    background: rgba(255, 255, 255, 0.12);
}
.tree-tooltip-plus {
    font-weight: 600;
    line-height: 1;
}
.tree-tooltip-swatch {
    display: inline-block;
    width: 9px;
    height: 9px;
    border-radius: 50%;
    flex-shrink: 0;
}
.tree-tooltip-hint {
    text-align: center;
    font-size: 11px;
    line-height: 1.35;
    opacity: 0.85;
    margin-top: 6px;
    padding-top: 5px;
    border-top: 1px solid rgba(255, 255, 255, 0.2);
    white-space: nowrap;
}
</style>
