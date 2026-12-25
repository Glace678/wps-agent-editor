import type { SystemFontFace } from '../utils/system-fonts'

function pdfBaseFont(
  fontId: string,
  faceName: string,
  weight: number,
  style: SystemFontFace['style'],
): SystemFontFace {
  return {
    fontId,
    familyName: 'Helvetica',
    displayName: `Helvetica ${faceName}`,
    faceName,
    faceIndex: 0,
    weight,
    style,
    stretch: 5,
    embedding: 'installable',
    subsetAllowed: true,
    outlineEmbeddingAllowed: true,
  }
}

export const PDF_BASE_FONTS = [
  pdfBaseFont('builtin:Helvetica', 'Regular', 400, 'normal'),
  pdfBaseFont('builtin:Helvetica-Bold', 'Bold', 700, 'normal'),
  pdfBaseFont('builtin:Helvetica-Oblique', 'Oblique', 400, 'oblique'),
  pdfBaseFont('builtin:Helvetica-BoldOblique', 'Bold Oblique', 700, 'oblique'),
]

export const PDF_BASE_FONT = PDF_BASE_FONTS[0]!

export type PdfMessageKey = 'encryptedPrompt' | 'passwordRetry' | 'passwordCancelled' | 'retryUnlock' | 'readOnly' | 'signed' | 'conflict' | 'invalidImage' | 'imageTooLarge' | 'saveCancelled' | 'workerEditsKept' | 'workerDegraded'
type PdfLanguage = 'en' | 'zh' | 'de' | 'es' | 'fr' | 'ja' | 'pt' | 'ru' | 'ar'

export const PDF_MESSAGES = {
  en: {
    encryptedPrompt: 'This PDF is encrypted. Enter its password to continue.',
    passwordRetry: 'The password was not accepted. Try again.',
    passwordCancelled: 'The encrypted PDF was not opened because no password was provided.',
    retryUnlock: 'Enter Password',
    readOnly: 'This PDF can be viewed, but its permissions do not allow annotations.',
    signed: 'This PDF contains signature fields. Changes can only be saved to a new file and may change signature verification status.',
    conflict: 'The file changed outside Office Agentic. Select OK to reload it and discard these edits, or Cancel to save the edits as a new PDF.',
    invalidImage: 'Choose a PNG, JPEG, or WebP image whose MIME type matches its file contents.',
    imageTooLarge: 'Images are limited to 25 MiB and 40 million pixels.',
    saveCancelled: 'Save As was cancelled.',
    workerEditsKept: 'The PDF worker is not responding. Your open edits have not been discarded; keep this tab open and try saving again once it responds.',
    workerDegraded: 'The PDF worker stopped responding. Please close and reopen the document.',
  },
  zh: {
    encryptedPrompt: '此 PDF 已加密。请输入密码以继续。',
    passwordRetry: '密码不正确，请重试。',
    passwordCancelled: '未提供密码，已取消打开加密 PDF。',
    retryUnlock: '重新输入密码',
    readOnly: '此 PDF 可以查看，但其权限不允许添加或修改注释。',
    signed: '此 PDF 包含签名字段，只能另存为新文件；后续修改可能改变签名验证状态。',
    conflict: '文件已被外部程序修改。选择“确定”将重新加载并放弃当前编辑；选择“取消”将把当前编辑另存为新 PDF。',
    invalidImage: '请选择 MIME 类型与文件内容一致的 PNG、JPEG 或 WebP 图片。',
    imageTooLarge: '图片不得超过 25 MiB 或 4000 万像素。',
    saveCancelled: '已取消另存为。',
    workerEditsKept: 'PDF 工作进程暂未响应。当前修改尚未丢弃，请保留此标签页，等待恢复后再次保存。',
    workerDegraded: 'PDF 工作进程已停止响应，请关闭后重新打开该文档。',
  },
  de: {
    encryptedPrompt: "Diese PDF ist verschlüsselt. Geben Sie das Passwort ein.",
    passwordRetry: "Das Passwort wurde nicht akzeptiert. Versuchen Sie es erneut.",
    passwordCancelled: "Die verschlüsselte PDF wurde ohne Passwort nicht geöffnet.",
    retryUnlock: "Passwort eingeben",
    readOnly: "Diese PDF kann angezeigt werden, lässt aber keine Anmerkungen zu.",
    signed: "Diese PDF enthält Signaturfelder. Änderungen können nur in einer neuen Datei gespeichert werden und die Signaturprüfung beeinflussen.",
    conflict: "Die Datei wurde außerhalb von Office Agentic geändert. Mit OK laden Sie sie neu und verwerfen diese Änderungen. Mit Abbrechen speichern Sie Ihre Änderungen als neue PDF.",
    invalidImage: "Wählen Sie eine PNG-, JPEG- oder WebP-Datei, deren MIME-Typ zum Inhalt passt.",
    imageTooLarge: "Bilder dürfen maximal 25 MiB und 40 Millionen Pixel groß sein.",
    saveCancelled: "„Speichern unter“ wurde abgebrochen.",
    workerEditsKept: "Die PDF-Verarbeitung antwortet nicht. Ihre offenen Änderungen bleiben erhalten. Lassen Sie den Tab offen und versuchen Sie erneut zu speichern, sobald die Verarbeitung fortgesetzt wird.",
    workerDegraded: "Die PDF-Verarbeitung antwortet nicht. Schließen und öffnen Sie das Dokument erneut.",
  },
  fr: {
    encryptedPrompt: "Ce PDF est chiffré. Saisissez son mot de passe.",
    passwordRetry: "Le mot de passe a été refusé. Réessayez.",
    passwordCancelled: "Le PDF chiffré n’a pas été ouvert faute de mot de passe.",
    retryUnlock: "Saisir le mot de passe",
    readOnly: "Ce PDF peut être consulté mais ne permet pas les annotations.",
    signed: "Ce PDF contient des champs de signature. Les modifications doivent être enregistrées dans un nouveau fichier et peuvent affecter la vérification des signatures.",
    conflict: "Le fichier a été modifié hors d’Office Agentic. OK le recharge et abandonne vos modifications. Annuler permet de les enregistrer dans un nouveau PDF.",
    invalidImage: "Choisissez une image PNG, JPEG ou WebP dont le type MIME correspond au contenu.",
    imageTooLarge: "Les images sont limitées à 25 Mio et à 40 millions de pixels.",
    saveCancelled: "L’enregistrement sous un autre nom a été annulé.",
    workerEditsKept: "Le moteur PDF ne répond plus. Vos modifications sont conservées. Gardez cet onglet ouvert et réessayez d’enregistrer dès que le moteur répond.",
    workerDegraded: "Le moteur PDF ne répond plus. Fermez puis rouvrez le document.",
  },
  es: {
    encryptedPrompt: "Este PDF está cifrado. Introduce su contraseña.",
    passwordRetry: "No se aceptó la contraseña. Inténtalo de nuevo.",
    passwordCancelled: "No se abrió el PDF cifrado porque no se introdujo una contraseña.",
    retryUnlock: "Introducir contraseña",
    readOnly: "Puedes ver este PDF, pero sus permisos no permiten anotaciones.",
    signed: "Este PDF contiene campos de firma. Los cambios solo se pueden guardar en un archivo nuevo y podrían afectar a la verificación de las firmas.",
    conflict: "El archivo se modificó fuera de Office Agentic. Pulsa Aceptar para volver a cargarlo y descartar los cambios, o Cancelar para guardarlos en un PDF nuevo.",
    invalidImage: "Elige una imagen PNG, JPEG o WebP cuyo tipo MIME corresponda a su contenido.",
    imageTooLarge: "El límite por imagen es de 25 MiB y 40 millones de píxeles.",
    saveCancelled: "Se canceló Guardar como.",
    workerEditsKept: "El motor PDF no responde. Se conservan tus cambios. Mantén abierta esta pestaña e intenta guardarlos cuando vuelva a responder.",
    workerDegraded: "El motor PDF no responde. Cierra el documento y vuelve a abrirlo.",
  },
  pt: {
    encryptedPrompt: "Este PDF está criptografado. Digite a senha.",
    passwordRetry: "A senha não foi aceita. Tente novamente.",
    passwordCancelled: "O PDF criptografado não foi aberto porque nenhuma senha foi fornecida.",
    retryUnlock: "Inserir senha",
    readOnly: "Você pode visualizar este PDF, mas as permissões não permitem anotações.",
    signed: "Este PDF contém campos de assinatura. As alterações só podem ser salvas em um novo arquivo e podem afetar a verificação das assinaturas.",
    conflict: "O arquivo foi alterado fora do Office Agentic. Selecione OK para recarregar e descartar suas alterações, ou Cancelar para salvá-las como um novo PDF.",
    invalidImage: "Escolha uma imagem PNG, JPEG ou WebP cujo tipo MIME corresponda ao conteúdo.",
    imageTooLarge: "O limite por imagem é de 25 MiB e 40 milhões de pixels.",
    saveCancelled: "A operação Salvar como foi cancelada.",
    workerEditsKept: "O mecanismo de PDF não está respondendo. Suas alterações foram preservadas. Mantenha esta aba aberta e tente salvar quando ele voltar a responder.",
    workerDegraded: "O mecanismo de PDF não está respondendo. Feche e abra o documento novamente.",
  },
  ja: {
    encryptedPrompt: "この PDF は暗号化されています。パスワードを入力してください。",
    passwordRetry: "パスワードが違います。もう一度入力してください。",
    passwordCancelled: "パスワードが入力されなかったため、暗号化された PDF は開いていません。",
    retryUnlock: "パスワードを入力",
    readOnly: "この PDF は閲覧できますが、注釈は許可されていません。",
    signed: "この PDF には署名欄があります。変更は別のファイルにのみ保存できます。署名の検証結果が変わる場合があります。",
    conflict: "ファイルが Office Agentic の外で変更されました。「OK」で変更を破棄して再読み込みします。「キャンセル」で変更を別の PDF に保存します。",
    invalidImage: "内容と MIME タイプが一致する PNG、JPEG、または WebP 画像を選択してください。",
    imageTooLarge: "画像の上限は 25 MiB、4,000 万ピクセルです。",
    saveCancelled: "名前を付けて保存をキャンセルしました。",
    workerEditsKept: "PDF の処理が応答していません。編集中の内容は破棄されていません。このタブを開いたまま、応答が戻ったらもう一度保存してください。",
    workerDegraded: "PDF の処理が応答していません。文書を閉じて開き直してください。",
  },
  ru: {
    encryptedPrompt: "Этот PDF зашифрован. Введите пароль.",
    passwordRetry: "Пароль не принят. Попробуйте ещё раз.",
    passwordCancelled: "Зашифрованный PDF не открыт: пароль не введён.",
    retryUnlock: "Ввести пароль",
    readOnly: "Этот PDF можно просматривать, но добавлять примечания нельзя.",
    signed: "В PDF есть поля подписи. Изменения можно сохранить только в новом файле; они могут повлиять на проверку подписей.",
    conflict: "Файл изменён вне Office Agentic. Нажмите «ОК», чтобы перезагрузить его и отбросить правки, или «Отмена», чтобы сохранить правки в новый PDF.",
    invalidImage: "Выберите PNG, JPEG или WebP с типом MIME, соответствующим содержимому.",
    imageTooLarge: "Ограничения для изображения: 25 МиБ и 40 миллионов пикселей.",
    saveCancelled: "Сохранение под другим именем отменено.",
    workerEditsKept: "Модуль PDF не отвечает. Ваши правки не потеряны. Оставьте вкладку открытой и попробуйте сохранить документ, когда модуль снова ответит.",
    workerDegraded: "Модуль PDF не отвечает. Закройте документ и откройте его снова.",
  },
  ar: {
    encryptedPrompt: "ملف PDF هذا مشفّر. أدخل كلمة المرور للمتابعة.",
    passwordRetry: "لم تُقبل كلمة المرور. حاول مرة أخرى.",
    passwordCancelled: "لم يُفتح ملف PDF المشفّر لعدم إدخال كلمة مرور.",
    retryUnlock: "إدخال كلمة المرور",
    readOnly: "يمكن عرض ملف PDF هذا، لكن أذوناته لا تسمح بالتعليقات التوضيحية.",
    signed: "يحتوي هذا الملف على حقول توقيع. لا يمكن حفظ التغييرات إلا في ملف جديد، وقد تتأثر نتيجة التحقق من التوقيع.",
    conflict: "تغيّر الملف خارج Office Agentic. اختر «موافق» لإعادة تحميله وتجاهل تعديلاتك، أو «إلغاء» لحفظ التعديلات في ملف PDF جديد.",
    invalidImage: "اختر صورة PNG أو JPEG أو WebP يتطابق نوع MIME الخاص بها مع محتواها.",
    imageTooLarge: "الحد الأقصى للصورة 25 ميبيبايت و40 مليون بكسل.",
    saveCancelled: "أُلغيت عملية الحفظ باسم.",
    workerEditsKept: "لا يستجيب محرّك PDF. لم تُفقد تعديلاتك. اترك علامة التبويب مفتوحة وحاول الحفظ مجددًا عندما يستجيب المحرّك.",
    workerDegraded: "لا يستجيب محرّك PDF. أغلق المستند ثم افتحه من جديد.",
  },
} as const satisfies Record<PdfLanguage, Record<PdfMessageKey, string>>

export function pdfMessage(language: string, key: PdfMessageKey): string {
  const base = language.toLowerCase().split(/[-_]/, 1)[0]
  const locale = Object.hasOwn(PDF_MESSAGES, base) ? base as PdfLanguage : 'en'
  return PDF_MESSAGES[locale][key]
}
