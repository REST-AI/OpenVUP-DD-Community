import { createSignal, Show } from 'solid-js'

// UID images use only the matching profile. A room ID cannot identify a person.
export function UidAvatar(props: { src?: string }) {
  const [failed, setFailed] = createSignal<string>()
  return (
    <Show when={props.src !== failed() && props.src} keyed>
      {url => (
        <img class="uid-avatar" src={url} loading="lazy" alt="" referrerpolicy="no-referrer"
          onError={() => setFailed(url)} />
      )}
    </Show>
  )
}
