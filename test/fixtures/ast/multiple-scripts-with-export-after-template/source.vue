<template>
    <div>{{ a }}</div>
</template>

<script>
let count = 0
</script>

<script setup>
const a = 42
export {a}
export {a as b}
const c = 42
</script>
