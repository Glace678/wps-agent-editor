import type { LanguageCode } from '../lib/i18n'
import { observeDocumentMutationRecords } from './dom-observer'

const WORD_TOOLBAR_TEXT_KEYS = [
  'undo',
  'redo',
  'search',
  'bold',
  'italic',
  'underline',
  'strikethrough',
  'clearFormatting',
  'copyFormat',
  'fontFamily',
  'fontSize',
  'color',
  'highlight',
  'linkedStyles',
  'formatText',
  'textAlign',
  'bulletList',
  'numberedList',
  'indentLeft',
  'indentRight',
  'lineHeight',
  'link',
  'image',
  'table',
  'tableActions',
  'addRowBefore',
  'addRowAfter',
  'addColumnBefore',
  'addColumnAfter',
  'deleteRow',
  'deleteColumn',
  'deleteTable',
  'removeBorders',
  'mergeCells',
  'splitCell',
  'fixTables',
  'ai',
  'tableOfContents',
  'directionLtr',
  'directionRtl',
  'trackChanges',
  'trackChangesOriginal',
  'trackChangesFinal',
  'ruler',
  'pageBreak',
  'formattingMarks',
  'zoom',
  'trackChangesAccept',
  'trackChangesReject',
  'documentEditingMode',
  'documentSuggestingMode',
  'documentViewingMode',
  'documentEditingModeDescription',
  'documentSuggestingModeDescription',
  'documentViewingModeDescription',
  'addComment',
] as const

export type WordToolbarTextKey = (typeof WORD_TOOLBAR_TEXT_KEYS)[number]
export type WordToolbarTexts = Record<WordToolbarTextKey, string>

export const WORD_TOOLBAR_DISABLED_TEXTS = {
  'zh-CN': '不可用',
  en: 'disabled',
  ja: '無効',
  es: 'deshabilitado',
  pt: 'desabilitado',
  de: 'deaktiviert',
  fr: 'désactivé',
  ru: 'недоступно',
  ar: 'معطّل',
} satisfies Record<LanguageCode, string>

/**
 * SuperDoc owns the toolbar text keys, so keep this adapter separate from the
 * app translation tree and require every supported app language at compile time.
 */
export const WORD_TOOLBAR_TEXTS = {
  'zh-CN': {
    undo: '撤销',
    redo: '重做',
    search: '查找',
    bold: '加粗',
    italic: '斜体',
    underline: '下划线',
    strikethrough: '删除线',
    clearFormatting: '清除格式',
    copyFormat: '格式刷',
    fontFamily: '字体',
    fontSize: '字号',
    color: '字体颜色',
    highlight: '突出显示颜色',
    linkedStyles: '样式',
    formatText: '设置文本格式',
    textAlign: '对齐方式',
    bulletList: '项目符号',
    numberedList: '编号',
    indentLeft: '减少缩进量',
    indentRight: '增加缩进量',
    lineHeight: '行距',
    link: '链接',
    image: '图片',
    table: '插入表格',
    tableActions: '表格选项',
    addRowBefore: '在上方插入行',
    addRowAfter: '在下方插入行',
    addColumnBefore: '在左侧插入列',
    addColumnAfter: '在右侧插入列',
    deleteRow: '删除行',
    deleteColumn: '删除列',
    deleteTable: '删除表格',
    removeBorders: '清除边框',
    mergeCells: '合并单元格',
    splitCell: '拆分单元格',
    fixTables: '修复表格',
    ai: 'AI 写作',
    tableOfContents: '目录',
    directionLtr: '从左到右',
    directionRtl: '从右到左',
    trackChanges: '修订',
    trackChangesOriginal: '显示原始版本',
    trackChangesFinal: '显示最终版本',
    ruler: '标尺',
    pageBreak: '分页符',
    formattingMarks: '显示或隐藏格式标记',
    zoom: '缩放',
    trackChangesAccept: '接受所选内容中的修订',
    trackChangesReject: '拒绝所选内容中的修订',
    documentEditingMode: '编辑',
    documentSuggestingMode: '修订',
    documentViewingMode: '查看',
    documentEditingModeDescription: '直接编辑文档',
    documentSuggestingModeDescription: '将编辑内容记录为修订',
    documentViewingModeDescription: '仅查看文档的最终版本',
    addComment: '新建批注',
  },
  en: {
    undo: 'Undo',
    redo: 'Redo',
    search: 'Search',
    bold: 'Bold',
    italic: 'Italic',
    underline: 'Underline',
    strikethrough: 'Strikethrough',
    clearFormatting: 'Clear formatting',
    copyFormat: 'Format painter',
    fontFamily: 'Font family',
    fontSize: 'Font size',
    color: 'Text color',
    highlight: 'Highlight color',
    linkedStyles: 'Linked styles',
    formatText: 'Format text',
    textAlign: 'Alignment',
    bulletList: 'Bullet list',
    numberedList: 'Numbered list',
    indentLeft: 'Decrease indent',
    indentRight: 'Increase indent',
    lineHeight: 'Line spacing',
    link: 'Link',
    image: 'Image',
    table: 'Insert table',
    tableActions: 'Table options',
    addRowBefore: 'Insert row above',
    addRowAfter: 'Insert row below',
    addColumnBefore: 'Insert column left',
    addColumnAfter: 'Insert column right',
    deleteRow: 'Delete row',
    deleteColumn: 'Delete column',
    deleteTable: 'Delete table',
    removeBorders: 'Remove borders',
    mergeCells: 'Merge cells',
    splitCell: 'Split cell',
    fixTables: 'Fix tables',
    ai: 'AI text generation',
    tableOfContents: 'Table of contents',
    directionLtr: 'Left-to-right',
    directionRtl: 'Right-to-left',
    trackChanges: 'Track Changes',
    trackChangesOriginal: 'Toggle Show Original',
    trackChangesFinal: 'Toggle Show Final',
    ruler: 'Ruler',
    pageBreak: 'Page break',
    formattingMarks: 'Show or hide formatting marks',
    zoom: 'Zoom',
    trackChangesAccept: 'Accept changes under selection',
    trackChangesReject: 'Reject changes under selection',
    documentEditingMode: 'Editing',
    documentSuggestingMode: 'Suggesting',
    documentViewingMode: 'Viewing',
    documentEditingModeDescription: 'Edit document directly',
    documentSuggestingModeDescription: 'Edits become suggestions',
    documentViewingModeDescription: 'View clean version of document only',
    addComment: 'Add comment',
  },
  ja: {
    undo: '元に戻す',
    redo: 'やり直す',
    search: '検索',
    bold: '太字',
    italic: '斜体',
    underline: '下線',
    strikethrough: '取り消し線',
    clearFormatting: '書式をクリア',
    copyFormat: '書式のコピー',
    fontFamily: 'フォント',
    fontSize: 'フォント サイズ',
    color: '文字の色',
    highlight: '蛍光ペンの色',
    linkedStyles: 'スタイル',
    formatText: '文字列の書式設定',
    textAlign: '配置',
    bulletList: '箇条書き',
    numberedList: '段落番号',
    indentLeft: 'インデントを減らす',
    indentRight: 'インデントを増やす',
    lineHeight: '行間',
    link: 'リンク',
    image: '画像',
    table: '表を挿入',
    tableActions: '表のオプション',
    addRowBefore: '上に行を挿入',
    addRowAfter: '下に行を挿入',
    addColumnBefore: '左に列を挿入',
    addColumnAfter: '右に列を挿入',
    deleteRow: '行の削除',
    deleteColumn: '列の削除',
    deleteTable: '表の削除',
    removeBorders: '枠線を削除',
    mergeCells: 'セルの結合',
    splitCell: 'セルの分割',
    fixTables: '表の修復',
    ai: 'AI テキスト生成',
    tableOfContents: '目次',
    directionLtr: '左から右',
    directionRtl: '右から左',
    trackChanges: '変更履歴の記録',
    trackChangesOriginal: '元の文書を表示',
    trackChangesFinal: '最終版を表示',
    ruler: 'ルーラー',
    pageBreak: '改ページ',
    formattingMarks: '編集記号の表示/非表示',
    zoom: 'ズーム',
    trackChangesAccept: '選択範囲の変更を承諾',
    trackChangesReject: '選択範囲の変更を元に戻す',
    documentEditingMode: '編集',
    documentSuggestingMode: '提案',
    documentViewingMode: '閲覧',
    documentEditingModeDescription: '文書を直接編集します',
    documentSuggestingModeDescription: '編集内容を提案として記録します',
    documentViewingModeDescription: '文書の最終版のみを表示します',
    addComment: 'コメントを追加',
  },
  es: {
    undo: 'Deshacer',
    redo: 'Rehacer',
    search: 'Buscar',
    bold: 'Negrita',
    italic: 'Cursiva',
    underline: 'Subrayado',
    strikethrough: 'Tachado',
    clearFormatting: 'Borrar formato',
    copyFormat: 'Copiar formato',
    fontFamily: 'Fuente',
    fontSize: 'Tamaño de fuente',
    color: 'Color del texto',
    highlight: 'Color de resaltado',
    linkedStyles: 'Estilos',
    formatText: 'Dar formato al texto',
    textAlign: 'Alineación',
    bulletList: 'Lista con viñetas',
    numberedList: 'Lista numerada',
    indentLeft: 'Disminuir sangría',
    indentRight: 'Aumentar sangría',
    lineHeight: 'Interlineado',
    link: 'Enlace',
    image: 'Imagen',
    table: 'Insertar tabla',
    tableActions: 'Opciones de tabla',
    addRowBefore: 'Insertar fila encima',
    addRowAfter: 'Insertar fila debajo',
    addColumnBefore: 'Insertar columna a la izquierda',
    addColumnAfter: 'Insertar columna a la derecha',
    deleteRow: 'Eliminar fila',
    deleteColumn: 'Eliminar columna',
    deleteTable: 'Eliminar tabla',
    removeBorders: 'Quitar bordes',
    mergeCells: 'Combinar celdas',
    splitCell: 'Dividir celdas',
    fixTables: 'Reparar tablas',
    ai: 'Generación de texto por IA',
    tableOfContents: 'Tabla de contenido',
    directionLtr: 'De izquierda a derecha',
    directionRtl: 'De derecha a izquierda',
    trackChanges: 'Control de cambios',
    trackChangesOriginal: 'Alternar mostrar original',
    trackChangesFinal: 'Alternar mostrar final',
    ruler: 'Regla',
    pageBreak: 'Salto de página',
    formattingMarks: 'Mostrar u ocultar marcas de formato',
    zoom: 'Zoom',
    trackChangesAccept: 'Aceptar cambios en la selección',
    trackChangesReject: 'Rechazar cambios en la selección',
    documentEditingMode: 'Edición',
    documentSuggestingMode: 'Sugerencias',
    documentViewingMode: 'Vista',
    documentEditingModeDescription: 'Editar el documento directamente',
    documentSuggestingModeDescription: 'Las ediciones se convierten en sugerencias',
    documentViewingModeDescription: 'Ver solo la versión final del documento',
    addComment: 'Agregar comentario',
  },
  pt: {
    undo: 'Desfazer',
    redo: 'Refazer',
    search: 'Pesquisar',
    bold: 'Negrito',
    italic: 'Itálico',
    underline: 'Sublinhado',
    strikethrough: 'Tachado',
    clearFormatting: 'Limpar formatação',
    copyFormat: 'Pincel de formatação',
    fontFamily: 'Fonte',
    fontSize: 'Tamanho da fonte',
    color: 'Cor do texto',
    highlight: 'Cor de realce',
    linkedStyles: 'Estilos',
    formatText: 'Formatar texto',
    textAlign: 'Alinhamento',
    bulletList: 'Lista com marcadores',
    numberedList: 'Lista numerada',
    indentLeft: 'Diminuir recuo',
    indentRight: 'Aumentar recuo',
    lineHeight: 'Espaçamento entre linhas',
    link: 'Link',
    image: 'Imagem',
    table: 'Inserir tabela',
    tableActions: 'Opções de tabela',
    addRowBefore: 'Inserir linha acima',
    addRowAfter: 'Inserir linha abaixo',
    addColumnBefore: 'Inserir coluna à esquerda',
    addColumnAfter: 'Inserir coluna à direita',
    deleteRow: 'Excluir linha',
    deleteColumn: 'Excluir coluna',
    deleteTable: 'Excluir tabela',
    removeBorders: 'Remover bordas',
    mergeCells: 'Mesclar células',
    splitCell: 'Dividir células',
    fixTables: 'Corrigir tabelas',
    ai: 'Geração de texto por IA',
    tableOfContents: 'Sumário',
    directionLtr: 'Da esquerda para a direita',
    directionRtl: 'Da direita para a esquerda',
    trackChanges: 'Controlar Alterações',
    trackChangesOriginal: 'Alternar mostrar original',
    trackChangesFinal: 'Alternar mostrar final',
    ruler: 'Régua',
    pageBreak: 'Quebra de página',
    formattingMarks: 'Mostrar ou ocultar marcas de formatação',
    zoom: 'Zoom',
    trackChangesAccept: 'Aceitar alterações na seleção',
    trackChangesReject: 'Rejeitar alterações na seleção',
    documentEditingMode: 'Edição',
    documentSuggestingMode: 'Sugestões',
    documentViewingMode: 'Visualização',
    documentEditingModeDescription: 'Editar o documento diretamente',
    documentSuggestingModeDescription: 'As edições se tornam sugestões',
    documentViewingModeDescription: 'Ver apenas a versão final do documento',
    addComment: 'Adicionar comentário',
  },
  de: {
    undo: 'Rückgängig',
    redo: 'Wiederholen',
    search: 'Suchen',
    bold: 'Fett',
    italic: 'Kursiv',
    underline: 'Unterstrichen',
    strikethrough: 'Durchgestrichen',
    clearFormatting: 'Formatierung löschen',
    copyFormat: 'Format übertragen',
    fontFamily: 'Schriftart',
    fontSize: 'Schriftgrad',
    color: 'Textfarbe',
    highlight: 'Texthervorhebungsfarbe',
    linkedStyles: 'Formatvorlagen',
    formatText: 'Text formatieren',
    textAlign: 'Ausrichtung',
    bulletList: 'Aufzählungszeichen',
    numberedList: 'Nummerierung',
    indentLeft: 'Einzug verkleinern',
    indentRight: 'Einzug vergrößern',
    lineHeight: 'Zeilenabstand',
    link: 'Link',
    image: 'Bild',
    table: 'Tabelle einfügen',
    tableActions: 'Tabellenoptionen',
    addRowBefore: 'Zeile oberhalb einfügen',
    addRowAfter: 'Zeile unterhalb einfügen',
    addColumnBefore: 'Spalte links einfügen',
    addColumnAfter: 'Spalte rechts einfügen',
    deleteRow: 'Zeile löschen',
    deleteColumn: 'Spalte löschen',
    deleteTable: 'Tabelle löschen',
    removeBorders: 'Rahmen entfernen',
    mergeCells: 'Zellen verbinden',
    splitCell: 'Zelle teilen',
    fixTables: 'Tabellen reparieren',
    ai: 'KI-Textgenerierung',
    tableOfContents: 'Inhaltsverzeichnis',
    directionLtr: 'Von links nach rechts',
    directionRtl: 'Von rechts nach links',
    trackChanges: 'Änderungen nachverfolgen',
    trackChangesOriginal: 'Original anzeigen umschalten',
    trackChangesFinal: 'Endgültige Version anzeigen umschalten',
    ruler: 'Lineal',
    pageBreak: 'Seitenumbruch',
    formattingMarks: 'Formatierungszeichen ein- oder ausblenden',
    zoom: 'Zoom',
    trackChangesAccept: 'Änderungen in der Auswahl annehmen',
    trackChangesReject: 'Änderungen in der Auswahl ablehnen',
    documentEditingMode: 'Bearbeiten',
    documentSuggestingMode: 'Vorschlagen',
    documentViewingMode: 'Anzeigen',
    documentEditingModeDescription: 'Dokument direkt bearbeiten',
    documentSuggestingModeDescription: 'Änderungen werden als Vorschläge erfasst',
    documentViewingModeDescription: 'Nur die endgültige Dokumentversion anzeigen',
    addComment: 'Kommentar hinzufügen',
  },
  fr: {
    undo: 'Annuler',
    redo: 'Rétablir',
    search: 'Rechercher',
    bold: 'Gras',
    italic: 'Italique',
    underline: 'Souligné',
    strikethrough: 'Barré',
    clearFormatting: 'Effacer la mise en forme',
    copyFormat: 'Reproduire la mise en forme',
    fontFamily: 'Police',
    fontSize: 'Taille de police',
    color: 'Couleur du texte',
    highlight: 'Couleur de surbrillance',
    linkedStyles: 'Styles',
    formatText: 'Mettre le texte en forme',
    textAlign: 'Alignement',
    bulletList: 'Liste à puces',
    numberedList: 'Liste numérotée',
    indentLeft: 'Diminuer le retrait',
    indentRight: 'Augmenter le retrait',
    lineHeight: 'Interligne',
    link: 'Lien',
    image: 'Image',
    table: 'Insérer un tableau',
    tableActions: 'Options du tableau',
    addRowBefore: 'Insérer une ligne au-dessus',
    addRowAfter: 'Insérer une ligne en dessous',
    addColumnBefore: 'Insérer une colonne à gauche',
    addColumnAfter: 'Insérer une colonne à droite',
    deleteRow: 'Supprimer la ligne',
    deleteColumn: 'Supprimer la colonne',
    deleteTable: 'Supprimer le tableau',
    removeBorders: 'Supprimer les bordures',
    mergeCells: 'Fusionner les cellules',
    splitCell: 'Fractionner la cellule',
    fixTables: 'Réparer les tableaux',
    ai: 'Génération de texte par IA',
    tableOfContents: 'Table des matières',
    directionLtr: 'De gauche à droite',
    directionRtl: 'De droite à gauche',
    trackChanges: 'Suivi des modifications',
    trackChangesOriginal: 'Afficher le document original',
    trackChangesFinal: 'Afficher la version finale',
    ruler: 'Règle',
    pageBreak: 'Saut de page',
    formattingMarks: 'Afficher ou masquer les marques de mise en forme',
    zoom: 'Zoom',
    trackChangesAccept: 'Accepter les modifications dans la sélection',
    trackChangesReject: 'Refuser les modifications dans la sélection',
    documentEditingMode: 'Modification',
    documentSuggestingMode: 'Suggestion',
    documentViewingMode: 'Lecture',
    documentEditingModeDescription: 'Modifier directement le document',
    documentSuggestingModeDescription: 'Les modifications deviennent des suggestions',
    documentViewingModeDescription: 'Afficher uniquement la version finale du document',
    addComment: 'Ajouter un commentaire',
  },
  ru: {
    undo: 'Отменить',
    redo: 'Повторить',
    search: 'Найти',
    bold: 'Полужирный',
    italic: 'Курсив',
    underline: 'Подчёркивание',
    strikethrough: 'Зачёркивание',
    clearFormatting: 'Очистить форматирование',
    copyFormat: 'Формат по образцу',
    fontFamily: 'Шрифт',
    fontSize: 'Размер шрифта',
    color: 'Цвет текста',
    highlight: 'Цвет выделения',
    linkedStyles: 'Стили',
    formatText: 'Форматировать текст',
    textAlign: 'Выравнивание',
    bulletList: 'Маркированный список',
    numberedList: 'Нумерованный список',
    indentLeft: 'Уменьшить отступ',
    indentRight: 'Увеличить отступ',
    lineHeight: 'Межстрочный интервал',
    link: 'Ссылка',
    image: 'Изображение',
    table: 'Вставить таблицу',
    tableActions: 'Параметры таблицы',
    addRowBefore: 'Вставить строку выше',
    addRowAfter: 'Вставить строку ниже',
    addColumnBefore: 'Вставить столбец слева',
    addColumnAfter: 'Вставить столбец справа',
    deleteRow: 'Удалить строку',
    deleteColumn: 'Удалить столбец',
    deleteTable: 'Удалить таблицу',
    removeBorders: 'Удалить границы',
    mergeCells: 'Объединить ячейки',
    splitCell: 'Разделить ячейку',
    fixTables: 'Исправить таблицы',
    ai: 'Генерация текста с помощью ИИ',
    tableOfContents: 'Оглавление',
    directionLtr: 'Слева направо',
    directionRtl: 'Справа налево',
    trackChanges: 'Исправления',
    trackChangesOriginal: 'Показать исходный документ',
    trackChangesFinal: 'Показать окончательный документ',
    ruler: 'Линейка',
    pageBreak: 'Разрыв страницы',
    formattingMarks: 'Показать или скрыть знаки форматирования',
    zoom: 'Масштаб',
    trackChangesAccept: 'Принять изменения в выделенном фрагменте',
    trackChangesReject: 'Отклонить изменения в выделенном фрагменте',
    documentEditingMode: 'Редактирование',
    documentSuggestingMode: 'Предложения',
    documentViewingMode: 'Просмотр',
    documentEditingModeDescription: 'Редактировать документ напрямую',
    documentSuggestingModeDescription: 'Сохранять правки как предложения',
    documentViewingModeDescription: 'Показывать только окончательную версию документа',
    addComment: 'Добавить примечание',
  },
  ar: {
    undo: 'تراجع',
    redo: 'إعادة',
    search: 'بحث',
    bold: 'غامق',
    italic: 'مائل',
    underline: 'تسطير',
    strikethrough: 'يتوسطه خط',
    clearFormatting: 'مسح التنسيق',
    copyFormat: 'نسخ التنسيق',
    fontFamily: 'الخط',
    fontSize: 'حجم الخط',
    color: 'لون النص',
    highlight: 'لون التمييز',
    linkedStyles: 'الأنماط',
    formatText: 'تنسيق النص',
    textAlign: 'المحاذاة',
    bulletList: 'قائمة نقطية',
    numberedList: 'قائمة رقمية',
    indentLeft: 'تقليل المسافة البادئة',
    indentRight: 'زيادة المسافة البادئة',
    lineHeight: 'تباعد الأسطر',
    link: 'ارتباط',
    image: 'صورة',
    table: 'إدراج جدول',
    tableActions: 'خيارات الجدول',
    addRowBefore: 'إدراج صف للأعلى',
    addRowAfter: 'إدراج صف للأسفل',
    addColumnBefore: 'إدراج عمود لليسار',
    addColumnAfter: 'إدراج عمود لليمين',
    deleteRow: 'حذف الصف',
    deleteColumn: 'حذف العمود',
    deleteTable: 'حذف الجدول',
    removeBorders: 'إزالة الحدود',
    mergeCells: 'دمج الخلايا',
    splitCell: 'تقسيم الخلايا',
    fixTables: 'إصلاح الجداول',
    ai: 'توليد النص بالذكاء الاصطناعي',
    tableOfContents: 'جدول المحتويات',
    directionLtr: 'من اليسار إلى اليمين',
    directionRtl: 'من اليمين إلى اليسار',
    trackChanges: 'تعقب التغييرات',
    trackChangesOriginal: 'تبديل إظهار الأصل',
    trackChangesFinal: 'تبديل إظهار النهائي',
    ruler: 'المسطرة',
    pageBreak: 'فاصل صفحات',
    formattingMarks: 'إظهار علامات التنسيق أو إخفاؤها',
    zoom: 'تكبير/تصغير',
    trackChangesAccept: 'قبول التغييرات في التحديد',
    trackChangesReject: 'رفض التغييرات في التحديد',
    documentEditingMode: 'تحرير',
    documentSuggestingMode: 'اقتراح',
    documentViewingMode: 'عرض',
    documentEditingModeDescription: 'تحرير المستند مباشرةً',
    documentSuggestingModeDescription: 'تحويل التعديلات إلى اقتراحات',
    documentViewingModeDescription: 'عرض النسخة النهائية من المستند فقط',
    addComment: 'إضافة تعليق',
  },
} satisfies Record<LanguageCode, WordToolbarTexts>

export function getWordToolbarTexts(language: LanguageCode): WordToolbarTexts {
  return WORD_TOOLBAR_TEXTS[language]
}

export type WordDocumentMode = 'editing' | 'suggesting' | 'viewing'

const LOCALIZED_DOCUMENT_MODE_LABELS = new Map<string, WordDocumentMode>([
  ['editing', 'editing'],
  ['suggesting', 'suggesting'],
  ['viewing', 'viewing'],
])

for (const texts of Object.values(WORD_TOOLBAR_TEXTS)) {
  LOCALIZED_DOCUMENT_MODE_LABELS.set(texts.documentEditingMode.trim().toLowerCase(), 'editing')
  LOCALIZED_DOCUMENT_MODE_LABELS.set(texts.documentSuggestingMode.trim().toLowerCase(), 'suggesting')
  LOCALIZED_DOCUMENT_MODE_LABELS.set(texts.documentViewingMode.trim().toLowerCase(), 'viewing')
}

export function resolveWordDocumentModeFromLabel(value: unknown): WordDocumentMode | null {
  if (typeof value !== 'string') return null
  return LOCALIZED_DOCUMENT_MODE_LABELS.get(value.trim().toLowerCase()) ?? null
}

const disabledTooltipMarkers = new Set(
  Object.values(WORD_TOOLBAR_DISABLED_TEXTS).map((text) => `(${text})`),
)

const SUPERDOC_CONTEXT_MENU_MAP: Record<string, Record<LanguageCode, string>> = {
  'Searching:': {
    'zh-CN': '搜索:',
    en: 'Searching:',
    ja: '検索:',
    es: 'Búsqueda:',
    pt: 'Pesquisando:',
    de: 'Suchen:',
    fr: 'Recherche :',
    ru: 'Поиск:',
    ar: 'بحث:',
  },
  'Insert text': {
    'zh-CN': '插入文本',
    en: 'Insert text',
    ja: 'テキストを挿入',
    es: 'Insertar texto',
    pt: 'Inserir texto',
    de: 'Text einfügen',
    fr: 'Insérer du texte',
    ru: 'Вставить текст',
    ar: 'إدراج نص',
  },
  'Replace text': {
    'zh-CN': '替换文本',
    en: 'Replace text',
    ja: 'テキストを置換',
    es: 'Reemplazar texto',
    pt: 'Substituir texto',
    de: 'Text ersetzen',
    fr: 'Remplacer le texte',
    ru: 'Заменить текст',
    ar: 'استبدال النص',
  },
  'Insert link': {
    'zh-CN': '插入链接',
    en: 'Insert link',
    ja: 'リンクを挿入',
    es: 'Insertar enlace',
    pt: 'Inserir link',
    de: 'Link einfügen',
    fr: 'Insérer un lien',
    ru: 'Вставить ссылку',
    ar: 'إدراج ارتباط',
  },
  'Insert table': {
    'zh-CN': '插入表格',
    en: 'Insert table',
    ja: '表を挿入',
    es: 'Insertar tabla',
    pt: 'Inserir tabela',
    de: 'Tabelle einfügen',
    fr: 'Insérer un tableau',
    ru: 'Вставить таблицу',
    ar: 'إدراج جدول',
  },
  'Edit table': {
    'zh-CN': '编辑表格',
    en: 'Edit table',
    ja: '表の編集',
    es: 'Editar tabla',
    pt: 'Editar tabela',
    de: 'Tabelle bearbeiten',
    fr: 'Modifier le tableau',
    ru: 'Изменить таблицу',
    ar: 'تحرير الجدول',
  },
  'Cut': {
    'zh-CN': '剪切',
    en: 'Cut',
    ja: '切り取り',
    es: 'Cortar',
    pt: 'Recortar',
    de: 'Ausschneiden',
    fr: 'Couper',
    ru: 'Вырезать',
    ar: 'قص',
  },
  'Copy': {
    'zh-CN': '复制',
    en: 'Copy',
    ja: 'コピー',
    es: 'Copiar',
    pt: 'Copiar',
    de: 'Kopieren',
    fr: 'Copier',
    ru: 'Копировать',
    ar: 'نسخ',
  },
  'Paste': {
    'zh-CN': '粘贴',
    en: 'Paste',
    ja: '貼り付け',
    es: 'Pegar',
    pt: 'Colar',
    de: 'Einfügen',
    fr: 'Coller',
    ru: 'Вставить',
    ar: 'لصق',
  },
  'Remove section': {
    'zh-CN': '删除分节',
    en: 'Remove section',
    ja: 'セクションを削除',
    es: 'Eliminar sección',
    pt: 'Remover seção',
    de: 'Abschnitt entfernen',
    fr: 'Supprimer la section',
    ru: 'Удалить раздел',
    ar: 'إزالة المقطع',
  },
  'Create section': {
    'zh-CN': '创建分节',
    en: 'Create section',
    ja: 'セクションを作成',
    es: 'Crear sección',
    pt: 'Criar seção',
    de: 'Abschnitt erstellen',
    fr: 'Créer une section',
    ru: 'Создать раздел',
    ar: 'إنشاء مقطع',
  },
  'Accept change': {
    'zh-CN': '接受修订',
    en: 'Accept change',
    ja: '変更を承諾',
    es: 'Aceptar cambio',
    pt: 'Aceitar alteração',
    de: 'Änderung annehmen',
    fr: 'Accepter la modification',
    ru: 'Принять изменение',
    ar: 'قبول التغيير',
  },
  'Reject change': {
    'zh-CN': '拒绝修订',
    en: 'Reject change',
    ja: '変更を元に戻す',
    es: 'Rechazar cambio',
    pt: 'Rejeitar alteração',
    de: 'Änderung ablehnen',
    fr: 'Refuser la modification',
    ru: 'Отклонить изменение',
    ar: 'رفض التغيير',
  },
  'Cell background': {
    'zh-CN': '单元格底纹',
    en: 'Cell background',
    ja: 'セルの背景色',
    es: 'Fondo de celda',
    pt: 'Plano de fundo da célula',
    de: 'Zellenhintergrund',
    fr: 'Arrière-plan de la cellule',
    ru: 'Фон ячейки',
    ar: 'خلفية الخلية',
  },
  'Update table of contents': {
    'zh-CN': '更新目录',
    en: 'Update table of contents',
    ja: '目次を更新',
    es: 'Actualizar tabla de contenido',
    pt: 'Atualizar sumário',
    de: 'Inhaltsverzeichnis aktualisieren',
    fr: 'Mettre à jour la table des matières',
    ru: 'Обновить оглавление',
    ar: 'تحديث جدول المحتويات',
  },
  'Restart numbering': {
    'zh-CN': '重新编号',
    en: 'Restart numbering',
    ja: '番号を振り直す',
    es: 'Reiniciar numeración',
    pt: 'Reiniciar numeração',
    de: 'Nummerierung neu beginnen',
    fr: 'Redémarrer la numérotation',
    ru: 'Начать нумерацию заново',
    ar: 'إعادة بدء الترقيم',
  },
  'Continue numbering': {
    'zh-CN': '继续编号',
    en: 'Continue numbering',
    ja: '番号を継続',
    es: 'Continuar numeración',
    pt: 'Continuar numeração',
    de: 'Nummerierung fortsetzen',
    fr: 'Continuer la numérotation',
    ru: 'Продолжить нумерацию',
    ar: 'متابعة الترقيم',
  },
  'Decrease indent': {
    'zh-CN': '减少缩进量',
    en: 'Decrease indent',
    ja: 'インデントを減らす',
    es: 'Disminuir sangría',
    pt: 'Diminuir recuo',
    de: 'Einzug verkleinern',
    fr: 'Diminuer le retrait',
    ru: 'Уменьшить отступ',
    ar: 'تقليل المسافة البادئة',
  },
  'Increase indent': {
    'zh-CN': '增加缩进量',
    en: 'Increase indent',
    ja: 'インデントを増やす',
    es: 'Aumentar sangría',
    pt: 'Aumentar recuo',
    de: 'Einzug vergrößern',
    fr: 'Augmenter le retrait',
    ru: 'Увеличить отступ',
    ar: 'زيادة المسافة البادئة',
  },
  'Insert row above': {
    'zh-CN': '在上方插入行',
    en: 'Insert row above',
    ja: '上に行を挿入',
    es: 'Insertar fila encima',
    pt: 'Inserir linha acima',
    de: 'Zeile oberhalb einfügen',
    fr: 'Insérer une ligne au-dessus',
    ru: 'Вставить строку выше',
    ar: 'إدراج صف للأعلى',
  },
  'Insert row below': {
    'zh-CN': '在下方插入行',
    en: 'Insert row below',
    ja: '下に行を挿入',
    es: 'Insertar fila debajo',
    pt: 'Inserir linha abaixo',
    de: 'Zeile unterhalb einfügen',
    fr: 'Insérer une ligne en dessous',
    ru: 'Вставить строку ниже',
    ar: 'إدراج صف للأسفل',
  },
  'Insert column left': {
    'zh-CN': '在左侧插入列',
    en: 'Insert column left',
    ja: '左に列を挿入',
    es: 'Insertar columna a la izquierda',
    pt: 'Inserir coluna à esquerda',
    de: 'Spalte links einfügen',
    fr: 'Insérer une colonne à gauche',
    ru: 'Вставить столбец слева',
    ar: 'إدراج عمود لليسار',
  },
  'Insert column right': {
    'zh-CN': '在右侧插入列',
    en: 'Insert column right',
    ja: '右に列を挿入',
    es: 'Insertar columna a la derecha',
    pt: 'Inserir coluna à direita',
    de: 'Spalte rechts einfügen',
    fr: 'Insérer une colonne à droite',
    ru: 'Вставить столбец справа',
    ar: 'إدراج عمود لليمين',
  },
  'Delete row': {
    'zh-CN': '删除行',
    en: 'Delete row',
    ja: '行の削除',
    es: 'Eliminar fila',
    pt: 'Excluir linha',
    de: 'Zeile löschen',
    fr: 'Supprimer la ligne',
    ru: 'Удалить строку',
    ar: 'حذف الصف',
  },
  'Delete column': {
    'zh-CN': '删除列',
    en: 'Delete column',
    ja: '列の削除',
    es: 'Eliminar columna',
    pt: 'Excluir coluna',
    de: 'Spalte löschen',
    fr: 'Supprimer la colonne',
    ru: 'Удалить столбец',
    ar: 'حذف العمود',
  },
  'Delete table': {
    'zh-CN': '删除表格',
    en: 'Delete table',
    ja: '表の削除',
    es: 'Eliminar tabla',
    pt: 'Excluir tabela',
    de: 'Tabelle löschen',
    fr: 'Supprimer le tableau',
    ru: 'Удалить таблицу',
    ar: 'حذف الجدول',
  },
  'Remove borders': {
    'zh-CN': '清除边框',
    en: 'Remove borders',
    ja: '枠線を削除',
    es: 'Quitar bordes',
    pt: 'Remover bordas',
    de: 'Rahmen entfernen',
    fr: 'Supprimer les bordures',
    ru: 'Удалить границы',
    ar: 'إزالة الحدود',
  },
  'Merge cells': {
    'zh-CN': '合并单元格',
    en: 'Merge cells',
    ja: 'セルの結合',
    es: 'Combinar celdas',
    pt: 'Mesclar células',
    de: 'Zellen verbinden',
    fr: 'Fusionner les cellules',
    ru: 'Объединить ячейки',
    ar: 'دمج الخلايا',
  },
  'Split cell': {
    'zh-CN': '拆分单元格',
    en: 'Split cell',
    ja: 'セルの分割',
    es: 'Dividir celdas',
    pt: 'Dividir células',
    de: 'Zelle teilen',
    fr: 'Fractionner la cellule',
    ru: 'Разделить ячейку',
    ar: 'تقسيم الخلايا',
  },
  'Fix tables': {
    'zh-CN': '修复表格',
    en: 'Fix tables',
    ja: '表の修復',
    es: 'Reparar tablas',
    pt: 'Corrigir tabelas',
    de: 'Tabellen reparieren',
    fr: 'Réparer les tableaux',
    ru: 'Исправить таблицы',
    ar: 'إصلاح الجداول',
  },
  'Add link': {
    'zh-CN': '添加链接',
    en: 'Add link',
    ja: 'リンクを追加',
    es: 'Añadir enlace',
    pt: 'Adicionar link',
    de: 'Link hinzufügen',
    fr: 'Ajouter un lien',
    ru: 'Добавить ссылку',
    ar: 'إضافة ارتباط',
  },
  'Edit link': {
    'zh-CN': '编辑链接',
    en: 'Edit link',
    ja: 'リンクを編集',
    es: 'Editar enlace',
    pt: 'Editar link',
    de: 'Link bearbeiten',
    fr: 'Modifier le lien',
    ru: 'Изменить ссылку',
    ar: 'تحرير الارتباط',
  },
  'Link details': {
    'zh-CN': '链接详情',
    en: 'Link details',
    ja: 'リンクの詳細',
    es: 'Detalles del enlace',
    pt: 'Detalhes do link',
    de: 'Link-Details',
    fr: 'Détails du lien',
    ru: 'Сведения о ссылке',
    ar: 'تفاصيل الارتباط',
  },
  'Page anchor': {
    'zh-CN': '页面锚点',
    en: 'Page anchor',
    ja: 'ページアンカー',
    es: 'Anclaje de página',
    pt: 'Âncora da página',
    de: 'Seitenanker',
    fr: 'Ancre de page',
    ru: 'Якорь страницы',
    ar: 'إشارة مرجعية في الصفحة',
  },
  'Apply': {
    'zh-CN': '应用',
    en: 'Apply',
    ja: '適用',
    es: 'Aplicar',
    pt: 'Aplicar',
    de: 'Übernehmen',
    fr: 'Appliquer',
    ru: 'Применить',
    ar: 'تطبيق',
  },
  'Remove': {
    'zh-CN': '移除',
    en: 'Remove',
    ja: '削除',
    es: 'Eliminar',
    pt: 'Remover',
    de: 'Entfernen',
    fr: 'Supprimer',
    ru: 'Удалить',
    ar: 'إزالة',
  },
  'None': {
    'zh-CN': '无颜色',
    en: 'None',
    ja: 'なし',
    es: 'Ninguno',
    pt: 'Nenhum',
    de: 'Keine',
    fr: 'Aucun',
    ru: 'Нет',
    ar: 'بلا',
  },
  'Custom colors': {
    'zh-CN': '自定义颜色',
    en: 'Custom colors',
    ja: 'カスタムの色',
    es: 'Colores personalizados',
    pt: 'Cores personalizadas',
    de: 'Benutzerdefinierte Farben',
    fr: 'Couleurs personnalisées',
    ru: 'Другие цвета',
    ar: 'ألوان مخصصة',
  },
}

const SUPERDOC_LINK_PLACEHOLDER_MAP: Record<string, Record<LanguageCode, string>> = {
  Text: {
    'zh-CN': '显示文本',
    en: 'Text',
    ja: '表示テキスト',
    es: 'Texto para mostrar',
    pt: 'Texto de exibição',
    de: 'Anzeigetext',
    fr: 'Texte à afficher',
    ru: 'Текст для отображения',
    ar: 'النص المعروض',
  },
  'Type or paste a link': {
    'zh-CN': '键入或粘贴链接',
    en: 'Type or paste a link',
    ja: 'リンクを入力または貼り付け',
    es: 'Escribe o pega un enlace',
    pt: 'Digite ou cole um link',
    de: 'Link eingeben oder einfügen',
    fr: 'Saisir ou coller un lien',
    ru: 'Введите или вставьте ссылку',
    ar: 'اكتب الرابط أو الصقه',
  },
}

const GO_TO_PREFIX_MAP: Record<LanguageCode, string> = {
  'zh-CN': '跳转至 ',
  en: 'Go to ',
  ja: '移動: ',
  es: 'Ir a ',
  pt: 'Ir para ',
  de: 'Gehe zu ',
  fr: 'Aller à ',
  ru: 'Перейти к ',
  ar: 'الانتقال إلى ',
}

/**
 * Resolve the stable (original English) lookup key for an element we already
 * localized once. Re-running with a new language must look up the stored English
 * source, not the currently-shown (already translated) text, otherwise switching
 * en->fr->de leaves the menu mixed.
 */
function resolveLocalizedKey(
  el: Element,
  fallback: string,
  map: Record<string, Record<string, string>>,
  language: LanguageCode,
): string {
  const stored = (el as HTMLElement).dataset?.waeI18nKey?.trim()
  if (stored) {
    if (fallback && fallback !== stored && fallback !== map[stored]?.[language] && map[fallback]) {
      return fallback
    }
    return stored
  }
  return fallback
}

function rememberLocalizedKey(el: Element, english: string): void {
  const dataset = (el as HTMLElement).dataset
  const trimmed = english.trim()
  if (dataset && trimmed && dataset.waeI18nKey !== trimmed) {
    dataset.waeI18nKey = trimmed
  }
}

function localizeElementText(
  el: HTMLElement,
  map: Record<string, Record<string, string>>,
  language: LanguageCode,
): void {
  const current = el.textContent?.trim() ?? ''
  const key = resolveLocalizedKey(el, current, map, language)
  const match = map[key]?.[language]
  if (match) {
    rememberLocalizedKey(el, key)
    if (el.textContent !== match) el.textContent = match
  }
}

function localizePlaceholder(
  input: HTMLInputElement,
  language: LanguageCode,
): void {
  const current = input.getAttribute('placeholder') ?? ''
  const key = input.dataset?.waeI18nPlaceholder?.trim() || current
  const match = SUPERDOC_LINK_PLACEHOLDER_MAP[key]?.[language]
  if (match) {
    if (input.dataset && !input.dataset.waeI18nPlaceholder && current.trim()) {
      input.dataset.waeI18nPlaceholder = current.trim()
    }
    if (input.placeholder !== match) input.placeholder = match
  }
}

function localizeSuperdocElements(root: ParentNode, language: LanguageCode): void {
  // 1. Tooltips
  const tooltipContents: Element[] = []
  if (root instanceof Element && root.matches('.sd-tooltip-content')) {
    tooltipContents.push(root)
  }
  tooltipContents.push(...root.querySelectorAll('.sd-tooltip-content'))

  const replacement = `(${WORD_TOOLBAR_DISABLED_TEXTS[language]})`
  for (const tooltip of tooltipContents) {
    for (const span of tooltip.querySelectorAll('span')) {
      if (disabledTooltipMarkers.has(span.textContent?.trim() ?? '')) {
        if (span.textContent !== replacement) span.textContent = replacement
      }
    }
  }

  // 2. Context Menu, Highlight Color Grid & Popovers (also revert back to 'en' when switching languages)
  const searchHeaderLabels = root instanceof Element && root.matches('.context-menu-search-header-label')
    ? [root as HTMLElement]
    : [...root.querySelectorAll<HTMLElement>('.context-menu-search-header-label')]
  for (const el of searchHeaderLabels) {
    localizeElementText(el, SUPERDOC_CONTEXT_MENU_MAP, language)
  }

  const menuSelector = '.context-menu-item, .toolbar-table-actions__item, .context-menu-default-content, .toolbar-table-actions__label, .none-option, .option-grid-ctn__subtitle'
  const items = root instanceof Element && root.matches(menuSelector)
    ? [root]
    : [...root.querySelectorAll(menuSelector)]
  const showTextFilter = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4
  for (const item of items) {
    const walker = globalThis.document?.createTreeWalker?.(item, showTextFilter)
    if (!walker) continue
    let node: Node | null = walker.nextNode()
    while (node) {
      const text = node.textContent?.trim() ?? ''
      const host = node.parentElement ?? item
      const key = resolveLocalizedKey(host, text, SUPERDOC_CONTEXT_MENU_MAP, language)
      const match = SUPERDOC_CONTEXT_MENU_MAP[key]?.[language]
      if (match) {
        rememberLocalizedKey(host, key)
        const nextText = node.textContent?.replace(text, match) ?? match
        if (node.textContent !== nextText) node.textContent = nextText
      }
      node = walker.nextNode()
    }
  }

  // 3. Link popover
  const linkPopovers = root instanceof Element && root.matches('.link-input-ctn')
    ? [root]
    : [...root.querySelectorAll('.link-input-ctn')]
  for (const popover of linkPopovers) {
    const title = popover.querySelector<HTMLElement>('.link-title')
    if (title) localizeElementText(title, SUPERDOC_CONTEXT_MENU_MAP, language)

    const textInput = popover.querySelector<HTMLInputElement>('input[name="text"]')
    if (textInput) localizePlaceholder(textInput, language)

    const urlInput = popover.querySelector<HTMLInputElement>('input[name="link"]')
    if (urlInput) localizePlaceholder(urlInput, language)

    const submitBtn = popover.querySelector<HTMLButtonElement>('.sd-submit-btn')
    if (submitBtn) localizeElementText(submitBtn, SUPERDOC_CONTEXT_MENU_MAP, language)

    const removeBtn = popover.querySelector<HTMLButtonElement>('.remove-btn')
    if (removeBtn) {
      for (const child of Array.from(removeBtn.childNodes)) {
        if (child.nodeType === 3 /* Node.TEXT_NODE */) {
          const text = child.textContent?.trim() ?? ''
          const key = resolveLocalizedKey(removeBtn, text, SUPERDOC_CONTEXT_MENU_MAP, language)
          const match = SUPERDOC_CONTEXT_MENU_MAP[key]?.[language]
          if (match) {
            rememberLocalizedKey(removeBtn, key)
            const nextText = ` ${match} `
            if (child.textContent !== nextText) child.textContent = nextText
          }
        }
      }
    }

    const anchorLink = popover.querySelector<HTMLAnchorElement>('.go-to-anchor a')
    if (anchorLink) {
      const currentText = anchorLink.textContent ?? ''
      let target = anchorLink.dataset?.waeI18nAnchorTarget
      if (currentText.startsWith('Go to ')) {
        target = currentText.substring(6)
        if (anchorLink.dataset) anchorLink.dataset.waeI18nAnchorTarget = target
      }
      if (target !== undefined) {
        const prefix = GO_TO_PREFIX_MAP[language] ?? 'Go to '
        const nextText = `${prefix}${target}`
        if (anchorLink.textContent !== nextText) anchorLink.textContent = nextText
      }
    }
  }
}

const TOOLBAR_ITEM_NAME_TO_TEXT_KEY: Record<string, WordToolbarTextKey> = {
  undo: 'undo',
  redo: 'redo',
  search: 'search',
  bold: 'bold',
  italic: 'italic',
  underline: 'underline',
  strike: 'strikethrough',
  clearFormatting: 'clearFormatting',
  copyFormat: 'copyFormat',
  fontFamily: 'fontFamily',
  fontSize: 'fontSize',
  color: 'color',
  highlight: 'highlight',
  linkedStyles: 'linkedStyles',
  formatText: 'formatText',
  textAlign: 'textAlign',
  list: 'bulletList',
  numberedlist: 'numberedList',
  indentleft: 'indentLeft',
  indentright: 'indentRight',
  lineHeight: 'lineHeight',
  link: 'link',
  image: 'image',
  table: 'table',
  tableActions: 'tableActions',
  ai: 'ai',
  tableOfContents: 'tableOfContents',
  directionLtr: 'directionLtr',
  directionRtl: 'directionRtl',
  trackChanges: 'trackChanges',
  ruler: 'ruler',
  pageBreak: 'pageBreak',
  formattingMarks: 'formattingMarks',
  zoom: 'zoom',
  acceptTrackedChangeBySelection: 'trackChangesAccept',
  rejectTrackedChangeOnSelection: 'trackChangesReject',
  addComment: 'addComment',
}

interface LiveToolbarItemLike {
  name?: { value?: string }
  tooltip?: { value?: string }
  attributes?: { value?: Record<string, unknown> }
}

interface LiveSuperToolbarLike {
  config?: { texts?: Record<string, string> }
  toolbarItems?: LiveToolbarItemLike[]
  overflowItems?: LiveToolbarItemLike[]
  updateToolbarState?: () => void
}

/**
 * Update a mounted SuperDoc toolbar's tooltips & config texts in place when the
 * UI language changes so the editor does not have to be destroyed/recreated.
 */
export function syncWordToolbarLanguage(
  toolbar: LiveSuperToolbarLike | null | undefined,
  language: LanguageCode,
): void {
  if (!toolbar) return
  const texts = getWordToolbarTexts(language)
  if (toolbar.config) {
    toolbar.config.texts = {
      ...(toolbar.config.texts ?? {}),
      ...texts,
    }
  }
  const allItems = [...(toolbar.toolbarItems ?? []), ...(toolbar.overflowItems ?? [])]
  for (const item of allItems) {
    const name = item?.name?.value
    if (!name) continue
    const textKey = TOOLBAR_ITEM_NAME_TO_TEXT_KEY[name]
    if (!textKey) continue
    const localizedLabel = texts[textKey]
    if (item.tooltip && typeof item.tooltip === 'object') {
      item.tooltip.value = localizedLabel
    }
    if (name === 'link' && item.attributes && typeof item.attributes === 'object') {
      const currentAttrs =
        item.attributes.value && typeof item.attributes.value === 'object'
          ? item.attributes.value
          : {}
      item.attributes.value = {
        ...currentAttrs,
        ariaLabel: localizedLabel,
      }
    }
  }
  toolbar.updateToolbarState?.()
}

/**
 * SuperDoc 1.44 appends a hard-coded English "(disabled)" marker after the
 * configured tooltip. Its tooltip and context menu are teleported to document.body,
 * so localize those unsupported fragments as they are mounted.
 */
const I18N_SCOPE_SELECTOR =
  '.sd-tooltip-content, .link-input-ctn, .context-menu, .toolbar-table-actions, .option-grid-ctn, .context-menu-item, .toolbar-table-actions__item, .none-option, .option-grid-ctn__subtitle'

function isInsideProseMirrorSurface(node: Node | null): boolean {
  let cur: Element | null =
    node instanceof Element ? node : node?.parentElement ?? null
  if (!cur) return false
  if ((cur as HTMLElement).isContentEditable === true) return true
  while (cur) {
    if (
      cur.classList?.contains('ProseMirror')
      || cur.getAttribute?.('contenteditable') === 'true'
    ) {
      return true
    }
    cur = cur.parentElement
  }
  return false
}

let activeI18nCleanup: (() => void) | null = null

export function installWordToolbarTooltipLocalization(language: LanguageCode): () => void {
  if (typeof document === 'undefined' || !document.body) return () => undefined

  localizeSuperdocElements(document.body, language)
  // Singleton observer: disconnect any previous install's subscription so repeated
  // installs do not stack overlapping callbacks re-localizing the same nodes.
  activeI18nCleanup?.()

  const pendingElements = new Set<Element>()
  let disposed = false

  const disposeObserver = observeDocumentMutationRecords(
    (records) => {
      if (disposed) return false
      let queued = false
      for (let i = 0; i < records.length; i += 1) {
        const record = records[i]
        if (record.type === 'characterData') {
          const parent = record.target.parentElement
          if (!parent || isInsideProseMirrorSurface(parent)) continue
          pendingElements.add(parent)
          queued = true
          continue
        }
        if (isInsideProseMirrorSurface(record.target)) continue
        for (const node of record.addedNodes) {
          if (node instanceof Element && !isInsideProseMirrorSurface(node)) {
            pendingElements.add(node)
            queued = true
          }
        }
      }
      return queued
    },
    () => {
      if (disposed || pendingElements.size === 0) return
      const batch = [...pendingElements]
      pendingElements.clear()
      const scopes = new Set<Element>()
      for (const el of batch) {
        if (!el.isConnected) continue
        scopes.add(el.closest(I18N_SCOPE_SELECTOR) ?? el)
      }
      for (const scope of scopes) {
        localizeSuperdocElements(scope, language)
      }
    },
    { characterData: true },
  )

  const cleanup = () => {
    if (disposed) return
    disposed = true
    pendingElements.clear()
    disposeObserver()
    if (activeI18nCleanup === cleanup) activeI18nCleanup = null
  }
  activeI18nCleanup = cleanup
  return cleanup
}
