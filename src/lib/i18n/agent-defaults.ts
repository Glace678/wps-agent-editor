import type { AgentConfig } from '../../types/agent'
import { getLoadedTranslation } from './locale-loader'
import type { LanguageCode } from './types'

type LocalizedAgentField = 'name' | 'role' | 'systemPrompt'
type AgentTranslationKey = 'newAgent' | 'customAssistant' | 'customAssistantPrompt'

// Keep only the 3 shipped default agent strings per locale here so startup does
// not statically import all 9 full translation dictionaries (456 KB raw).
const SHIPPED_AGENT_DEFAULTS: Record<LanguageCode, Record<AgentTranslationKey, string>> = {
  'zh-CN': {
    newAgent: '新建 Agent',
    customAssistant: '自定义助手',
    customAssistantPrompt: '你是一名实用的 AI 助手。请遵循用户指示，准确、高效地协助编辑文档。',
  },
  en: {
    newAgent: 'New Agent',
    customAssistant: 'Custom Assistant',
    customAssistantPrompt:
      "You are a helpful AI assistant. Follow the user's instructions and help them edit documents accurately and efficiently.",
  },
  ja: {
    newAgent: '新しい Agent',
    customAssistant: 'カスタムアシスタント',
    customAssistantPrompt:
      'あなたは有用な AI アシスタントです。ユーザーの指示に従い、文書を正確かつ効率的に編集できるよう支援してください。',
  },
  es: {
    newAgent: 'Nuevo Agent',
    customAssistant: 'Asistente personalizado',
    customAssistantPrompt:
      'Eres un asistente de IA útil. Sigue las instrucciones del usuario y ayúdale a editar documentos con precisión y eficiencia.',
  },
  pt: {
    newAgent: 'Novo Agent',
    customAssistant: 'Assistente Personalizado',
    customAssistantPrompt:
      'Você é um assistente de IA prestativo. Siga as instruções do usuário e ajude a editar documentos com precisão e eficiência.',
  },
  de: {
    newAgent: 'Neuer Agent',
    customAssistant: 'Benutzerdefinierter Assistent',
    customAssistantPrompt:
      'Sie sind ein hilfreicher KI-Assistent. Befolgen Sie die Anweisungen des Benutzers und unterstützen Sie ihn dabei, Dokumente präzise und effizient zu bearbeiten.',
  },
  fr: {
    newAgent: 'Nouvel Agent',
    customAssistant: 'Assistant personnalisé',
    customAssistantPrompt:
      'Vous êtes un assistant IA utile. Suivez les instructions de l’utilisateur et aidez-le à modifier ses documents avec précision et efficacité.',
  },
  ru: {
    newAgent: 'Новый Agent',
    customAssistant: 'Настраиваемый помощник',
    customAssistantPrompt:
      'Вы полезный ИИ-помощник. Следуйте инструкциям пользователя и помогайте точно и эффективно редактировать документы.',
  },
  ar: {
    newAgent: 'Agent جديد',
    customAssistant: 'مساعد مخصص',
    customAssistantPrompt:
      'أنت مساعد ذكاء اصطناعي مفيد. اتبع تعليمات المستخدم وساعده على تحرير المستندات بدقة وكفاءة.',
  },
}

function getAgentDefaultsForLanguage(
  code: LanguageCode,
): Record<AgentTranslationKey, string> {
  const loaded = getLoadedTranslation(code)?.agents
  return loaded ?? SHIPPED_AGENT_DEFAULTS[code]
}

const DEFAULT_AGENT_FIELDS: ReadonlyArray<{
  field: LocalizedAgentField
  key: AgentTranslationKey
}> = [
  { field: 'name', key: 'newAgent' },
  { field: 'role', key: 'customAssistant' },
  { field: 'systemPrompt', key: 'customAssistantPrompt' },
]

/**
 * In-session origin tracker: for each agent id, the language whose shipped
 * default a still-default field currently holds. A field is re-localised only
 * while it still equals that origin default — a user edit breaks the match and
 * the field is left untouched. We deliberately do NOT infer "shipped default"
 * from a fuzzy string match against every language, because a user can
 * legitimately type text that happens to equal one of those defaults.
 *
 * This is a session-level guard; a persisted `defaultSource` marker on
 * AgentConfig (owned by the types/components partition) would make bootstrap
 * fully exact across reloads.
 */
const defaultOriginByAgent = new Map<
  string,
  Partial<Record<LocalizedAgentField, LanguageCode>>
>()

function detectOriginLanguage(
  value: string,
  key: AgentTranslationKey,
): LanguageCode | null {
  for (const code of Object.keys(SHIPPED_AGENT_DEFAULTS) as LanguageCode[]) {
    if (getAgentDefaultsForLanguage(code)[key] === value) return code
  }
  return null
}

/**
 * Translate only shipped Agent defaults. Custom names, roles, and prompts are user data
 * and must not be rewritten when the application language changes.
 */
export function localizeAgentDefaults<T extends Pick<AgentConfig, LocalizedAgentField>>(
  agent: T,
  language: LanguageCode,
): T {
  const localized = { ...agent }
  const target = getAgentDefaultsForLanguage(language)
  const agentId = (agent as Partial<AgentConfig>).id

  for (const { field, key } of DEFAULT_AGENT_FIELDS) {
    const value = agent[field]
    if (typeof value !== 'string' || value.length === 0) continue

    let originRecord = agentId ? defaultOriginByAgent.get(agentId) : undefined
    const origin = originRecord?.[field]

    if (origin) {
      // Already tracked: only re-localise while the field still holds the
      // shipped default of the origin language. Any user edit breaks equality.
      if (getAgentDefaultsForLanguage(origin)[key] === value) {
        localized[field] = target[key]
        originRecord![field] = language
      }
      continue
    }

    // First sight of this agent/field: bootstrap only when the current value is
    // a shipped default, then pin its origin so later edits are respected.
    const detected = detectOriginLanguage(value, key)
    if (!detected) continue
    if (!agentId) {
      // No stable id to anchor the origin (e.g. an unsaved draft) — localise
      // once to match existing behaviour, but we cannot protect edits later.
      localized[field] = target[key]
      continue
    }
    if (!originRecord) {
      originRecord = {}
      defaultOriginByAgent.set(agentId, originRecord)
    }
    originRecord[field] = language
    localized[field] = target[key]
  }

  return localized
}
