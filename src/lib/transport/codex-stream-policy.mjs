export function isCodexLifecycleStart(event) {
  return (
    (event?.type === 'response.created' || event?.type === 'response.in_progress') &&
    typeof event.response?.id === 'string' &&
    event.response.id.length > 0 &&
    !event.response.error &&
    (!event.response.status || event.response.status === 'in_progress')
  )
}
