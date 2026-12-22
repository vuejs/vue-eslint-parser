<script setup>
    import { h } from 'vue'
    import UserList from './UserList.vue'
    const userList = () => h('ul')
</script>

<template>
    <user-list />
    <UserList />
</template>
