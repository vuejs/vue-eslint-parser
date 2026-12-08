<script setup>
    import Comp from './Comp.vue'
    const items = []
</script>

<template>
    <Comp v-slot="{ items }" :list="items">{{ items }}</Comp>
</template>
