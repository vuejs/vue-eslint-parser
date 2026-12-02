<script lang="ts">
export default {}
</script>

<script setup lang="ts">
type Props = {msg: string}
type Emits = {change: [value: string]}
defineProps<Props>()
export type {Props}
export type {Emits as ChangeEmits}
</script>

<template>
    <div>{{ msg }}</div>
</template>
