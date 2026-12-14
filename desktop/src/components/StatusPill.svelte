<script lang="ts">
  interface Props {
    tone: 'neutral' | 'ok' | 'warn' | 'danger' | 'busy'
    label: string
  }
  let { tone, label }: Props = $props()
</script>

<span class="status-pill" data-tone={tone}>
  <span class="status-dot" aria-hidden="true"></span>
  {label}
</span>
