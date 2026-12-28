// A title's name on a card or a row (#859): the one in the chosen language, or
// the next one while its card is peeked (`use-title-peek.ts`). It draws text
// and no element, and it is a component so that a peek renders this text again
// and not the whole view. The card is the nearest `data-peek` element around it.

import {
  computed,
  defineComponent,
  getCurrentInstance,
  onMounted,
  shallowRef,
  type PropType
} from 'vue'
import type { NamedAnime } from '@shared/anime-title'
import { nextName, shownName } from '../../composables/use-title-language'
import { cardOf, peekedCard } from '../../composables/use-title-peek'

export default defineComponent({
  name: 'TitleName',
  props: {
    title: { type: String, default: '' },
    names: { type: Object as PropType<NamedAnime['titles']>, default: undefined }
  },
  setup(props) {
    const card = shallowRef<Element | null>(null)
    const instance = getCurrentInstance()!
    onMounted(() => {
      card.value = cardOf((instance.proxy!.$el as Node).parentElement)
    })
    const peeked = computed(() => card.value !== null && peekedCard.value === card.value)
    return () => (peeked.value ? nextName : shownName)(props.title, props.names)
  }
})
