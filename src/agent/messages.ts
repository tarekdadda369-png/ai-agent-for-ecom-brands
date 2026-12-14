/**
 * messages.ts — the FIXED sentences the agent can send, in one place.
 *
 * Since the AI agent (agent.ts, AGENT_MODE=llm) handles real conversations,
 * only a few of these are used in normal operation: greetings, thanks,
 * hand-off, voice/attachment notices and comment replies. The rest is the
 * BACKUP script: used only when the AI is down, over its limits, or when
 * AGENT_MODE=rules. Keep them — they are what customers get during an outage.
 *
 * Want to change a fixed sentence? Edit the text here — nothing else.
 * Each message exists in Arabic (ar), French (fr) and English (en); the
 * customer gets ONE of them, in their own language (see lang.ts).
 *
 * Rules for editing:
 *  - Keep it short: one or two lines, like a real shop assistant.
 *  - Never promise a refund, a discount or a delivery date here.
 *  - ${...} parts are filled in by the code (product name, price, sizes…).
 */
import type { Lang } from './lang.js';

type T = Record<Lang, string>;
const pick = (lang: Lang, t: T): string => t[lang];

export const msg = {
  // --- Hand-off to a human -------------------------------------------------
  handoff: (l: Lang) => pick(l, {
    ar: 'شكراً لتواصلك 🙏 حوّلت رسالتك لفريق المتجر وسيرد عليك شخص قريباً.',
    fr: 'Merci 🙏 J’ai transmis votre message à l’équipe du magasin, une personne vous répond très vite.',
    en: 'Thank you 🙏 I’ve passed this to the store team and a person will reply shortly.',
  }),
  unsupportedAttachment: (l: Lang) => pick(l, {
    ar: 'شكراً 🙏 سيطّلع شخص من المتجر على رسالتك قريباً.',
    fr: 'Merci 🙏 une personne du magasin va regarder votre message très vite.',
    en: 'Thanks 🙏 a person from the store will look at this shortly.',
  }),
  voiceTypeInstead: (l: Lang) => pick(l, {
    ar: 'عذراً، لم أستطع سماع الرسالة الصوتية 🙏 هل يمكنك كتابتها؟',
    fr: 'Désolé, je n’ai pas pu écouter le message vocal 🙏 Pouvez-vous l’écrire ?',
    en: 'Sorry, I couldn’t hear the voice message 🙏 Could you type it instead?',
  }),

  // --- Greeting, catalog, info --------------------------------------------
  welcome: (l: Lang, store: string, list: string) => pick(l, {
    ar: `أهلاً بك في ${store}! 👋\n${list}\n\nاسأل عن السعر أو المقاس أو التوصيل، أو اكتب "أريد الطلب".`,
    fr: `Bienvenue chez ${store} ! 👋\n${list}\n\nDemandez le prix, la taille ou la livraison, ou écrivez « je veux commander ».`,
    en: `Welcome to ${store}! 👋\n${list}\n\nAsk about price, size or delivery, or send "I want to order".`,
  }),
  catalog: (l: Lang, list: string) => pick(l, {
    ar: `هذه منتجاتنا:\n${list}\n\nأخبرني باسم المنتج وسأعطيك السعر والمقاسات.`,
    fr: `Voici nos produits :\n${list}\n\nDites-moi lequel vous intéresse et je vous donne le prix et les tailles.`,
    en: `Here are our products:\n${list}\n\nTell me which one and I’ll give you the price and sizes.`,
  }),
  howToOrder: (l: Lang) => pick(l, {
    ar: 'للطلب اكتب: "أريد الطلب" 🛍️',
    fr: 'Pour commander, écrivez : « je veux commander » 🛍️',
    en: 'To order, send: "I want to order" 🛍️',
  }),
  genericFallback: (l: Lang, list: string) => pick(l, {
    ar: `أهلاً! أستطيع مساعدتك في السعر والمقاسات والتوصيل والطلب.\n${list}\nأي منتج يعجبك؟`,
    fr: `Bonjour ! Je peux vous aider pour le prix, les tailles, la livraison et la commande.\n${list}\nQuel produit vous intéresse ?`,
    en: `Hello! I can help with price, sizes, delivery and ordering.\n${list}\nWhich product would you like?`,
  }),
  sharedPost: (l: Lang, list: string) => pick(l, {
    ar: `اختيار جميل 😍 أي منتج تقصد؟\n${list}`,
    fr: `Joli choix 😍 De quel produit s’agit-il ?\n${list}`,
    en: `Nice choice 😍 Which product is it?\n${list}`,
  }),
  thanksAfterOrder: (l: Lang) => pick(l, {
    ar: 'العفو 🤍 طلبك مسجّل، وسنتصل بك للتأكيد قبل الشحن.',
    fr: 'Avec plaisir 🤍 Votre commande est enregistrée, nous vous appelons pour confirmer avant l’envoi.',
    en: 'You’re welcome 🤍 Your order is saved — we’ll call you to confirm before shipping.',
  }),
  thanks: (l: Lang) => pick(l, {
    ar: 'العفو 🤍 أنا هنا إذا احتجت أي شيء.',
    fr: 'Avec plaisir 🤍 Je reste disponible si besoin.',
    en: 'You’re welcome 🤍 I’m here if you need anything.',
  }),

  // --- Labels used inside product cards -----------------------------------
  label: {
    price: (l: Lang) => pick(l, { ar: 'السعر', fr: 'Prix', en: 'Price' }),
    fabric: (l: Lang) => pick(l, { ar: 'القماش', fr: 'Tissu', en: 'Fabric' }),
    sizes: (l: Lang) => pick(l, { ar: 'المقاسات المتوفرة', fr: 'Tailles disponibles', en: 'Sizes in stock' }),
    outOfStock: (l: Lang) => pick(l, { ar: 'نفدت', fr: 'épuisées', en: 'out of stock' }),
    none: (l: Lang) => pick(l, { ar: 'لا يوجد', fr: 'aucune', en: 'none' }),
    delivery: (l: Lang) => pick(l, { ar: 'التوصيل', fr: 'Livraison', en: 'Delivery' }),
    payment: (l: Lang) => pick(l, { ar: 'الدفع', fr: 'Paiement', en: 'Payment' }),
    size: (l: Lang) => pick(l, { ar: 'المقاس', fr: 'Taille', en: 'Size' }),
    name: (l: Lang) => pick(l, { ar: 'الاسم', fr: 'Nom', en: 'Name' }),
    phone: (l: Lang) => pick(l, { ar: 'الهاتف', fr: 'Téléphone', en: 'Phone' }),
    city: (l: Lang) => pick(l, { ar: 'المدينة', fr: 'Ville', en: 'City' }),
  },

  // --- Order flow -----------------------------------------------------------
  orderStart: (l: Lang, product: string, price: string) => pick(l, {
    ar: `ممتاز! لنكمل طلب ${product} (${price}).\nما هو الاسم الكامل؟`,
    fr: `Parfait ! On finalise votre commande : ${product} (${price}).\nQuel est votre nom complet ?`,
    en: `Great! Let’s complete your order: ${product} (${price}).\nWhat is your full name?`,
  }),
  askName: (l: Lang) => pick(l, { ar: 'ما هو الاسم الكامل؟', fr: 'Quel est votre nom complet ?', en: 'What is your full name?' }),
  askPhone: (l: Lang) => pick(l, {
    ar: 'شكراً! ما هو رقم الهاتف؟',
    fr: 'Merci ! Quel est votre numéro de téléphone ?',
    en: 'Thanks! What is your phone number?',
  }),
  askPhoneAgain: (l: Lang) => pick(l, { ar: 'ما هو رقم الهاتف؟', fr: 'Quel est votre numéro de téléphone ?', en: 'What is your phone number?' }),
  askCity: (l: Lang, examples: string) => pick(l, {
    ar: `ما هي المدينة؟ (مثال: ${examples})`,
    fr: `Dans quelle ville ? (ex. ${examples})`,
    en: `Which city? (e.g. ${examples})`,
  }),
  askSize: (l: Lang, sizes: string) => pick(l, {
    ar: `ما هو المقاس؟ المتوفر: ${sizes}`,
    fr: `Quelle taille ? Disponibles : ${sizes}`,
    en: `What size? Available: ${sizes}`,
  }),
  fakeName: (l: Lang) => pick(l, {
    ar: 'من فضلك أرسل اسمك الحقيقي الكامل (مثال: سارة أحمد).',
    fr: 'Merci d’envoyer votre vrai nom complet (ex. Sara Ahmed).',
    en: 'Please send your real full name (e.g. Sara Ahmed).',
  }),
  invalidPhone: (l: Lang, reason: string, dial: string) => pick(l, {
    ar: `رقم الهاتف غير صحيح (${reason}). أرسل رقماً حقيقياً، مثال: ‎+${dial} …`,
    fr: `Ce numéro ne semble pas correct (${reason}). Envoyez un vrai numéro, ex. +${dial} …`,
    en: `That phone number doesn’t look right (${reason}). Please send a real number, e.g. +${dial} …`,
  }),
  orderReceived: (l: Lang, lines: { product: string; size: string; price: string; name: string; phone: string; city: string; payment: string }) => {
    const size = lines.size ? `${msg.label.size(l)}: ${lines.size} · ` : '';
    const details = `${lines.product}\n${size}${msg.label.price(l)}: ${lines.price}\n${msg.label.name(l)}: ${lines.name} · ${msg.label.phone(l)}: ${lines.phone} · ${msg.label.city(l)}: ${lines.city}\n${msg.label.payment(l)}: ${lines.payment}`;
    return pick(l, {
      ar: `تم استلام طلبك! ✅\n${details}\nسنتصل بك للتأكيد قبل الشحن.`,
      fr: `Commande reçue ! ✅\n${details}\nNous vous appelons pour confirmer avant l’envoi.`,
      en: `Order received! ✅\n${details}\nWe’ll call you to confirm before shipping.`,
    });
  },
  confirmOrder: (l: Lang, summary: string) => pick(l, {
    ar: `${summary}\nنؤكد الطلب؟ (نعم / لا)`,
    fr: `${summary}\nJe confirme la commande ? (oui / non)`,
    en: `${summary}\nShall I confirm the order? (yes / no)`,
  }),
  orderUnderReview: (l: Lang) => pick(l, {
    ar: 'طلبك قيد المراجعة من فريقنا — سنتصل بك للتأكيد قبل الشحن.',
    fr: 'Votre commande est en cours de vérification — l’équipe vous appelle avant l’envoi.',
    en: 'Your order is being reviewed by our team — they will call you to confirm before shipping.',
  }),
  orderInProgress: (l: Lang) => pick(l, {
    ar: 'لديك طلب قيد الإكمال — أكمله أولاً أو اكتب "إلغاء" لإلغائه.',
    fr: 'Vous avez déjà une commande en cours — terminez-la d’abord ou écrivez « annuler ».',
    en: 'You already have an order in progress — finish it first, or write "cancel" to cancel it.',
  }),
  sizeNotOffered: (l: Lang, size: string, avail: string) => pick(l, {
    ar: `المقاس ${size} غير متوفر لهذا المنتج. المتوفر: ${avail}`,
    fr: `La taille ${size} n’existe pas pour ce produit. Disponibles : ${avail}`,
    en: `Size ${size} is not available for this product. Available: ${avail}`,
  }),
  sizeOutOfStock: (l: Lang, size: string, avail: string) => pick(l, {
    ar: `عذراً، المقاس ${size} نفد حالياً. المتوفر: ${avail} — اختر مقاساً آخر.`,
    fr: `Désolé, la taille ${size} est épuisée. Disponibles : ${avail} — choisissez une autre taille.`,
    en: `Sorry, size ${size} is out of stock right now. Available: ${avail} — pick another size.`,
  }),
  duplicateQuestion: (l: Lang, product: string, size: string) => pick(l, {
    ar: `لاحظت أنك طلبت ${product} (${size}) قبل قليل. هل طلبت مرتين بالخطأ؟ أجب "نعم" لتأكيد الطلب الثاني، أو "لا" لإلغائه.`,
    fr: `Vous avez déjà commandé ${product} (${size}) il y a peu. Commande en double par erreur ? Répondez « oui » pour confirmer la 2e, ou « non » pour l’annuler.`,
    en: `It looks like you already ordered ${product} (${size}) a short while ago. Did you order twice by mistake? Reply "yes" to confirm the second order, or "no" to cancel it.`,
  }),
  duplicateCancelled: (l: Lang) => pick(l, {
    ar: 'تمام — ألغيت الطلب المكرر. طلبك الأول ما زال قائماً.',
    fr: 'D’accord — la commande en double est annulée. La première reste active.',
    en: 'OK — the duplicate order was cancelled. Your first order is still active.',
  }),

  // --- Cancel ----------------------------------------------------------------
  draftCancelled: (l: Lang) => pick(l, {
    ar: 'تم إلغاء طلبك. إذا أردت الطلب لاحقاً اكتب "أريد الطلب".',
    fr: 'Votre commande est annulée. Écrivez « je veux commander » quand vous voulez.',
    en: 'Your order has been cancelled. Send "I want to order" anytime to order again.',
  }),
  orderCancelled: (l: Lang, product: string) => pick(l, {
    ar: `تم إلغاء طلبك (${product}) — لن يتم شحنه.`,
    fr: `Votre commande (${product}) est annulée — elle ne sera pas envoyée.`,
    en: `Your order (${product}) has been cancelled — it will not be shipped.`,
  }),
  confirmCancel: (l: Lang, product: string) => pick(l, {
    ar: `هل تريد إلغاء طلبك (${product})؟ أجب "نعم" للإلغاء أو "لا" للإبقاء عليه.`,
    fr: `Voulez-vous annuler votre commande (${product}) ? Répondez « oui » pour annuler ou « non » pour la garder.`,
    en: `Do you want to cancel your order (${product})? Reply "yes" to cancel or "no" to keep it.`,
  }),
  cancelKept: (l: Lang) => pick(l, {
    ar: 'تمام 👍 طلبك ما زال قائماً.',
    fr: 'Très bien 👍 votre commande est maintenue.',
    en: 'OK 👍 your order is still active.',
  }),
  noOrderToCancel: (l: Lang) => pick(l, {
    ar: 'ليس لديك طلب حالي لإلغائه. للطلب اكتب "أريد الطلب".',
    fr: 'Vous n’avez pas de commande en cours à annuler. Pour commander, écrivez « je veux commander ».',
    en: 'You have no current order to cancel. Send "I want to order" to order.',
  }),
  alreadyOnItsWay: (l: Lang) => pick(l, {
    ar: 'طلبك في الطريق بالفعل ولا يمكن إلغاؤه أو تغييره الآن. حوّلت طلبك لفريق المتجر وسيتواصل معك.',
    fr: 'Votre commande est déjà en route et ne peut plus être annulée ni modifiée. J’ai prévenu l’équipe, elle vous contacte.',
    en: 'Your order is already on its way and cannot be cancelled or changed now. I’ve passed this to the store team — they will contact you.',
  }),
  isolation: (l: Lang) => pick(l, {
    ar: 'عذراً، أستطيع تعديل طلباتك أنت فقط. لإلغاء طلبك اكتب "إلغاء طلبي".',
    fr: 'Désolé, je ne peux modifier que vos propres commandes. Pour annuler la vôtre, écrivez « annuler ma commande ».',
    en: 'Sorry — I can only change your own orders. To cancel yours, write "cancel my order".',
  }),

  // --- Change ----------------------------------------------------------------
  changeWhat: (l: Lang) => pick(l, {
    ar: 'ماذا تريد تغييره — المقاس، المدينة، الهاتف، المنتج أو الدفع؟',
    fr: 'Que voulez-vous changer — taille, ville, téléphone, produit ou paiement ?',
    en: 'What would you like to change — size, city, phone, product or payment?',
  }),
  noOrderToChange: (l: Lang) => pick(l, {
    ar: 'ليس لديك طلب حالي لتغييره. للطلب اكتب "أريد الطلب".',
    fr: 'Vous n’avez pas de commande en cours à modifier. Pour commander, écrivez « je veux commander ».',
    en: 'You have no current order to change. Send "I want to order" to order.',
  }),
  changed: (l: Lang, field: 'size' | 'city' | 'phone' | 'name' | 'product' | 'payment', value: string) => {
    const f: Record<typeof field, T> = {
      size: { ar: 'المقاس', fr: 'la taille', en: 'Size' },
      city: { ar: 'مدينة التوصيل', fr: 'la ville de livraison', en: 'Delivery city' },
      phone: { ar: 'رقم الهاتف', fr: 'le numéro', en: 'Phone number' },
      name: { ar: 'الاسم', fr: 'le nom', en: 'Name' },
      product: { ar: 'المنتج', fr: 'le produit', en: 'Product' },
      payment: { ar: 'طريقة الدفع', fr: 'le paiement', en: 'Payment method' },
    };
    return pick(l, {
      ar: `تم تغيير ${f[field].ar} إلى ${value}.`,
      fr: `C’est fait : ${f[field].fr} est maintenant ${value}.`,
      en: `${f[field].en} changed to ${value}.`,
    });
  },
  whichSize: (l: Lang) => pick(l, { ar: 'أي مقاس تريد؟ (مثال: M)', fr: 'Quelle taille voulez-vous ? (ex. M)', en: 'Which size would you like? (e.g. M)' }),
  whichProduct: (l: Lang, list: string) => pick(l, {
    ar: `أي منتج تريد؟\n${list}`,
    fr: `Quel produit voulez-vous ?\n${list}`,
    en: `Which product would you like?\n${list}`,
  }),
  newCity: (l: Lang) => pick(l, { ar: 'ما هي المدينة الجديدة؟', fr: 'Quelle est la nouvelle ville ?', en: 'What is the new city?' }),
  newPhone: (l: Lang) => pick(l, { ar: 'ما هو رقم الهاتف الجديد؟', fr: 'Quel est le nouveau numéro ?', en: 'What is the new phone number?' }),
  realName: (l: Lang) => pick(l, { ar: 'من فضلك أرسل الاسم الحقيقي الكامل.', fr: 'Merci d’envoyer le vrai nom complet.', en: 'Please send the real full name.' }),
  paymentList: (l: Lang, methods: string) => pick(l, {
    ar: `طرق الدفع المتاحة: ${methods}. أي طريقة تريد؟`,
    fr: `Moyens de paiement : ${methods}. Lequel préférez-vous ?`,
    en: `Available payment methods: ${methods}. Which one would you like?`,
  }),
  catalogMissing: (l: Lang) => msg.handoff(l),

  // --- Order status ------------------------------------------------------------
  statusInProgress: (l: Lang, product: string, next: string) => pick(l, {
    ar: `طلبك قيد الإكمال: ${product} — ${next}`,
    fr: `Votre commande est en cours : ${product} — ${next}`,
    en: `Your order is still being placed: ${product} — ${next}`,
  }),
  noCurrentOrder: (l: Lang) => pick(l, {
    ar: 'ليس لديك طلب حالي. للطلب اكتب "أريد الطلب".',
    fr: 'Vous n’avez pas de commande en cours. Pour commander, écrivez « je veux commander ».',
    en: 'You have no current order. Send "I want to order" to order.',
  }),
  status: (l: Lang, status: string) => {
    const s: Record<string, T> = {
      new: { ar: 'تم استلام طلبك — سنتصل بك للتأكيد قبل الشحن.', fr: 'Commande reçue — nous vous appelons pour confirmer avant l’envoi.', en: 'Order status: received — the store will call you to confirm before shipping.' },
      needs_review: { ar: 'طلبك قيد المراجعة من فريق المتجر.', fr: 'Votre commande est en cours de vérification par l’équipe.', en: 'Order status: under review by the store team.' },
      confirmed: { ar: 'تم تأكيد طلبك — يتم تجهيزه الآن.', fr: 'Commande confirmée — en préparation.', en: 'Order status: confirmed — it is being prepared.' },
      shipped: { ar: 'طلبك في الطريق إليك! 🚚', fr: 'Votre commande est en route ! 🚚', en: 'Order status: shipped — on its way to you! 🚚' },
      delivered: { ar: 'تم توصيل طلبك. شكراً لك!', fr: 'Commande livrée. Merci !', en: 'Order status: delivered — thank you!' },
      cancelled: { ar: 'تم إلغاء طلبك.', fr: 'Votre commande est annulée.', en: 'Order status: cancelled.' },
      refused: { ar: 'تم تسجيل رفض الاستلام — سيتواصل معك فريق المتجر.', fr: 'Refus de livraison enregistré — l’équipe vous contacte.', en: 'Order status: refused delivery — the store team will contact you.' },
    };
    return pick(l, s[status] ?? { ar: 'حالة طلبك قيد التحديث — سيتواصل معك المتجر.', fr: 'Le statut est en cours de mise à jour — le magasin vous contacte.', en: 'Your order status is being updated — the store will contact you.' });
  },

  // --- Problems that go to a human ------------------------------------------
  refusedNoted: (l: Lang) => pick(l, {
    ar: 'تم تسجيل ذلك — لن نعيد الشحن دون تأكيد منك. سيتواصل معك فريق المتجر.',
    fr: 'C’est noté — nous ne renverrons rien sans votre accord. L’équipe vous contacte.',
    en: 'Noted — we will not reship without your confirmation. The store team will contact you.',
  }),
  discount: (l: Lang) => pick(l, {
    ar: 'لا أستطيع تقديم خصم بنفسي — حوّلت طلبك لفريق المتجر وسيرد عليك قريباً.',
    fr: 'Je ne peux pas accorder de remise moi-même — j’ai transmis votre demande à l’équipe, elle vous répond vite.',
    en: 'I can’t offer a discount myself — I’ve passed this to the store team and they will reply shortly.',
  }),

  // --- Reminders ----------------------------------------------------------------
  abandonedReminder: (l: Lang, product: string) => pick(l, {
    ar: `ما زلت هنا؟ 🙂 كنت تطلب ${product} — أرسل المعلومة التالية وسأكمل طلبك.`,
    fr: `Toujours là ? 🙂 Vous commandiez ${product} — envoyez l’info suivante et je finalise.`,
    en: `Still there? 🙂 You were ordering ${product} — reply with the next detail and I’ll complete your order.`,
  }),

  // --- Comments (public reply under a post) --------------------------------------
  commentPublic: (l: Lang) => pick(l, {
    ar: 'أرسلنا لك التفاصيل في الخاص ❤️',
    fr: 'On vous a envoyé les détails en privé ❤️',
    en: 'Sent you the details in DM ❤️',
  }),
  commentPrivateFooter: (l: Lang, withSize = false) => pick(l, {
    ar: `للطلب ابعثلنا هنا: ${withSize ? 'المقاس، ' : ''}الاسم الكامل، رقم الهاتف والمدينة 📦`,
    fr: `Pour commander, envoyez-nous ici : ${withSize ? 'la taille, ' : ''}nom complet, téléphone et ville 📦`,
    en: `To order, send us here: ${withSize ? 'size, ' : ''}full name, phone number and city 📦`,
  }),
  commentComplaint: (l: Lang) => pick(l, {
    ar: 'نعتذر عن ذلك 🙏 سيتواصل معك فريقنا في الخاص قريباً.',
    fr: 'Désolé pour cela 🙏 notre équipe vous écrit en privé très vite.',
    en: 'Sorry about this 🙏 our team will reply to you in DM shortly.',
  }),
};

/** Yes / no answers in the three languages (+ common dialect forms). */
export const YES_WORDS = ['yes', 'yeah', 'yep', 'ok', 'okay', 'confirm', 'oui', 'ouais', 'dac', "d'accord", 'نعم', 'ايوه', 'أيوه', 'اكيد', 'أكيد', 'صح', 'اه', 'آه', 'ah', 'iyeh', 'wah', 'ih', 'ey', 'إيه', 'ايه', 'واه'];
export const NO_WORDS = ['no', 'nope', 'non', 'لا', 'لاء', 'la', 'lla', 'خلاص لا'];
