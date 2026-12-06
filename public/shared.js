// HTML-escape user-supplied text before it goes into an innerHTML template.
function esc(s) { return String(s==null?'':s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
// ══════════════════════════════════════════
// Tommy LC CRM — Shared Utilities (PostgreSQL)
// ══════════════════════════════════════════
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

const API = '';

function authHeaders(extra) {
 const h = extra || {};
 try {
   const s = JSON.parse(sessionStorage.getItem('lc_session') || localStorage.getItem('lc_session') || 'null');
   if (s && s.token) h['Authorization'] = 'Bearer ' + s.token;
 } catch {}
 return h;
}
async function handleRes(r, path) {
 if (r.status === 401 && !String(path).includes('/auth/login')) {
   sessionStorage.removeItem('lc_session'); localStorage.removeItem('lc_session');
   window.location.replace('login.html');
   throw new Error('Session expired — please sign in again.');
 }
 if (!r.ok) { const e = await r.json().catch(()=>({})); throw new Error(e.error || r.statusText); }
 return r.json();
}
async function apiGet(path) {
 return handleRes(await fetch(API + path, { headers: authHeaders() }), path);
}
async function apiPost(path, data) {
 return handleRes(await fetch(API + path, { method:'POST', headers: authHeaders({'Content-Type':'application/json'}), body: JSON.stringify(data) }), path);
}
async function apiPut(path, data) {
 return handleRes(await fetch(API + path, { method:'PUT', headers: authHeaders({'Content-Type':'application/json'}), body: JSON.stringify(data) }), path);
}
async function apiPatch(path, data) {
 return handleRes(await fetch(API + path, { method:'PATCH', headers: authHeaders({'Content-Type':'application/json'}), body: JSON.stringify(data) }), path);
}
async function apiDelete(path, body) {
 const opts = { method:'DELETE', headers: authHeaders() };
 if (body) { opts.headers = authHeaders({'Content-Type':'application/json'}); opts.body = JSON.stringify(body); }
 return handleRes(await fetch(API + path, opts), path);
}

function genId() {
 return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/* ══════════════════════════════════════
   i18n — English / Русский / Oʻzbek
══════════════════════════════════════ */
const LANGS = { en:{name:'English',flag:'🇬🇧'}, ru:{name:'Русский',flag:'🇷🇺'}, uz:{name:"Oʻzbek",flag:'🇺🇿'} };
function getLang(){ try { return localStorage.getItem('lc_lang') || 'en'; } catch { return 'en'; } }
function setLang(l){ try { localStorage.setItem('lc_lang', l); } catch {} location.reload(); }

const I18N = {
 ru: {
  "Dashboard":"Главная","Leads":"Лиды","Students":"Студенты","Groups":"Группы","Finance":"Финансы",
  "Teachers":"Учителя","Staff":"Персонал","Actions":"Действия","Classrooms":"Кабинеты","Archived":"Архив",
  "Learning Center":"Учебный центр","Sign Out":"Выйти","Search students…":"Поиск студентов…","Search…":"Поиск…",
  "Welcome back":"С возвращением","Sign in to continue":"Войдите, чтобы продолжить","Phone Number":"Номер телефона",
  "Password":"Пароль","Sign In →":"Войти →","Are you the creator?":"Вы создатель?","Sign in":"Войти",
  "Active Students":"Активные студенты","currently enrolled":"сейчас зачислены","Debtors":"Должники",
  "negative balance":"отрицательный баланс","Paid":"Оплачено","invoices settled":"оплаченные счета","Leads ":"Лиды ",
  "in pipeline":"в воронке","Trial":"Пробный","on trial period":"на пробном периоде","Absent Today":"Отсутствуют сегодня",
  "not in class today":"нет на занятии","Timetable":"Расписание","Odd Days":"Нечётные дни","Even Days":"Чётные дни",
  "Custom":"Свои","All Groups":"Все группы","Classroom":"Кабинет",
  "Add New":"Добавить","Add Student":"Добавить студента","Add Group":"Добавить группу","Add Staff":"Добавить сотрудника",
  "New Payment":"Новый платёж","Export":"Экспорт","Register Lead":"Зарегистрировать лида","Add":"Добавить",
  "Save":"Сохранить","Save Payment":"Сохранить платёж","Save Group":"Сохранить группу","Cancel":"Отмена",
  "Edit":"Изменить","Delete":"Удалить","Close":"Закрыть","Levels":"Уровни","Save Prices":"Сохранить цены",
  "First Name":"Имя","Last Name":"Фамилия","Phone":"Телефон","Role":"Роль","Name":"Имя","Status":"Статус",
  "Level":"Уровень","Active":"Активный","Inactive":"Неактивный","Notes":"Заметки","Comments":"Комментарии",
  "All Levels":"Все уровни","All Statuses":"Все статусы","All Types":"Все типы","Payments":"Платежи",
  "Phone *":"Телефон *","First Name *":"Имя *","Last Name *":"Фамилия *","Role *":"Роль *","Student *":"Студент *",
  "Group":"Группа","Test Result":"Результат теста","Current Level":"Текущий уровень","Address":"Адрес","Grade":"Класс","School":"Школа",
  "balance":"баланс","Attendance":"Посещаемость","Exams":"Экзамены","History":"История","Save Attendance":"Сохранить",
  "Back":"Назад","Profile":"Профиль","Activate":"Активировать","Waitlist":"Лист ожидания","Registration":"Регистрация",
  "Outstanding Debt":"Задолженность","Revenue":"Доход","Expected Monthly":"Ожидаемо в месяц","All-Time Revenue":"Доход за всё время",
  "Job title":"Должность","Job title *":"Должность *","Settings":"Настройки",
  "Good morning":"Доброе утро","Good afternoon":"Добрый день","Good evening":"Добрый вечер",
  "Here's what's happening at Tommy Learning Center today.":"Вот что происходит в Tommy Learning Center сегодня.",

  "To Do List":"Список дел","Support":"Поддержка","Notifications":"Уведомления","Archived":"Архив",
  "Restore":"Восстановить","Archive":"Архивировать","Manage Reasons":"Управлять причинами",
  "Archive Reasons":"Причины архивации","Previously Active":"Ранее активные",
  "Leads / Never Active":"Лиды / Никогда не активные","Blacklisted":"Чёрный список",
  "All Reasons":"Все причины","Select a reason…":"Выберите причину…","Reason":"Причина",
  "Comment":"Комментарий","Fixed reason — cannot be removed":"Фиксированная причина — нельзя удалить",
  "Custom Reasons":"Пользовательские причины","None.":"Нет.",
  "New reason…":"Новая причина…","Blacklist":"Чёрный список",

  "Add Staff Member":"Добавить сотрудника","Edit Staff Member":"Редактировать сотрудника",
  "Full access to everything.":"Полный доступ ко всему.",
  "CEO":"CEO","Admin":"Администратор","Manager":"Менеджер","Head Admin":"Главный администратор",
  "Teacher":"Учитель","Support Teacher":"Учитель поддержки",
  "All Staff":"Весь персонал","All Roles":"Все роли","All Teachers":"Все учителя",

  "High":"Высокий","Medium":"Средний","Low":"Низкий","Overdue":"Просрочено",
  "Due Today":"Сегодня","Due This Week":"На этой неделе","Priority":"Приоритет",
  "All Priorities":"Все приоритеты","All Due Dates":"Все сроки",
  "Title":"Заголовок","Title *":"Заголовок *","Due Date":"Срок","Due Date *":"Срок *",
  "Due Time":"Время","Due Time *":"Время *","Assign To":"Назначить",
  "Assign To *":"Назначить *","Select member…":"Выбрать участника…",
  "Edit Task":"Редактировать задачу","Delete this task?":"Удалить эту задачу?",
  "Completed":"Завершено","Add Task":"Добавить задачу",

  "By Month":"По месяцам","By Student":"По студенту","Collected":"Собрано",
  "Charged":"Начислено","Gap":"Разница","Pending":"Ожидание","Failed":"Ошибка",
  "Auto":"Авто","Cash":"Наличные","Card":"Карта","Amount":"Сумма",
  "Amount *":"Сумма *","Amount (UZS)":"Сумма (UZS)","Amount (UZS) *":"Сумма (UZS) *",
  "Payment Type":"Тип платежа","Payment Type *":"Тип платежа *",
  "Month covered":"Месяц","Month covered *":"Месяц *","Date":"Дата",
  "Edit Payment":"Редактировать платёж","Delete this payment?":"Удалить этот платёж?",
  "All Time":"Всё время","This Month":"Этот месяц","This Week":"Эта неделя",
  "Highest amount":"Наибольшая сумма","Lowest amount":"Наименьшая сумма",
  "Newest first":"Сначала новые","Oldest first":"Сначала старые",
  "Expected":"Ожидаемый","Credit (positive)":"Кредит (положительный)",
  "Debt (negative)":"Долг (отрицательный)","Debt (UZS)":"Долг (UZS)",
  "All Balances":"Все балансы",

  "Edit Lead":"Редактировать лида","Edit Student":"Редактировать студента",
  "Edit Group":"Редактировать группу","Enroll Student":"Зачислить студента",
  "Registration":"Регистрация","Waitlist":"Лист ожидания","Frozen":"Заморожен",
  "Converted":"Конвертирован","Converted to student":"Конвертирован в студента",
  "Source":"Источник","All Sources":"Все источники","Phone Numbers":"Телефоны",
  "Select new group *":"Выбрать новую группу *","Move…":"Переместить…",

  "Actor":"Актор","Created by":"Создал","All Actors":"Все акторы",
  "Assigned by Me":"Назначено мной","Assigned to":"Назначено","Select…":"Выбрать…",
  "Select priority…":"Выбрать приоритет…","Select reason…":"Выбрать причину…",

  "Description":"Описание","Note *":"Заметка *","Photo":"Фото","Theme":"Тема",
  "Duration":"Продолжительность","Duration *":"Продолжительность *",
  "Schedule Type":"Тип расписания","Schedule Type *":"Тип расписания *",
  "Start Date":"Дата начала","Start Date *":"Дата начала *",
  "Start Time":"Время начала","Start Time *":"Время начала *","Days *":"Дни *",
  "No available slots":"Нет доступных слотов","No repeat":"Без повтора",
  "Every day":"Каждый день","Every week":"Каждую неделю",
  "Every 2 weeks":"Каждые 2 недели","Every month":"Каждый месяц",
  "Native Language *":"Родной язык *","Level Name":"Название уровня",
  "Price (UZS)":"Цена (UZS)","Time":"Время","Time *":"Время *",

  "Deleted.":"Удалено.","Saved.":"Сохранено.","Updated!":"Обновлено!",
  "Student archived.":"Студент архивирован.","Lead archived.":"Лид архивирован.",
  "Error restoring.":"Ошибка восстановления.","Error archiving student.":"Ошибка архивации.",
  "Error saving.":"Ошибка сохранения.","Error deleting.":"Ошибка удаления.",
  "Error loading group.":"Ошибка загрузки группы.","Enter a reason.":"Введите причину.",
  "Enter a note.":"Введите заметку.","Enter a valid amount.":"Введите корректную сумму.",
  "Comment required for blacklist.":"Комментарий обязателен для чёрного списка.",
  "Name required.":"Имя обязательно.","Phone required.":"Телефон обязателен.",
  "Select at least one role.":"Выберите хотя бы одну роль.",
  "Password required.":"Пароль обязателен.","Student restored.":"Студент восстановлен.",
  "Call logged.":"Звонок записан.","Comment added.":"Комментарий добавлен.",
  "Attendance saved!":"Посещаемость сохранена!","Attendance saved.":"Посещаемость сохранена.",
  "Delete this comment?":"Удалить этот комментарий?","Delete this call log?":"Удалить этот звонок?",
  "Delete this session?":"Удалить эту сессию?",

  "Fined Students":"Оштрафованные студенты","Absences This Month":"Пропуски в этом месяце",
  "Absent":"Отсутствует","Final":"Финальный",
  "By A-Z":"По А-Я","By Z-A":"По Я-А","Student A→Z":"Студент А→Я",
  "Last comment":"Последний комментарий",
  "No container":"Без контейнера","Completion":"Завершение"
 },
 uz: {
  "Dashboard":"Asosiy","Leads":"Lidlar","Students":"Oʻquvchilar","Groups":"Guruhlar","Finance":"Moliya",
  "Teachers":"Oʻqituvchilar","Staff":"Xodimlar","Actions":"Amallar","Classrooms":"Sinflar","Archived":"Arxiv",
  "Learning Center":"Oʻquv markazi","Sign Out":"Chiqish","Search students…":"Oʻquvchilarni qidirish…","Search…":"Qidirish…",
  "Welcome back":"Xush kelibsiz","Sign in to continue":"Davom etish uchun kiring","Phone Number":"Telefon raqami",
  "Password":"Parol","Sign In →":"Kirish →","Are you the creator?":"Siz yaratuvchimisiz?","Sign in":"Kirish",
  "Active Students":"Faol oʻquvchilar","currently enrolled":"hozir oʻqiydi","Debtors":"Qarzdorlar",
  "negative balance":"manfiy balans","Paid":"Toʻlangan","invoices settled":"toʻlangan toʻlovlar","Leads ":"Lidlar ",
  "in pipeline":"jarayonda","Trial":"Sinov","on trial period":"sinov muddatida","Absent Today":"Bugun yoʻq",
  "not in class today":"bugun darsda yoʻq","Timetable":"Dars jadvali","Odd Days":"Toq kunlar","Even Days":"Juft kunlar",
  "Custom":"Maxsus","All Groups":"Barcha guruhlar","Classroom":"Sinf",
  "Add New":"Qoʻshish","Add Student":"Oʻquvchi qoʻshish","Add Group":"Guruh qoʻshish","Add Staff":"Xodim qoʻshish",
  "New Payment":"Yangi toʻlov","Export":"Eksport","Register Lead":"Lid qoʻshish","Add":"Qoʻshish",
  "Save":"Saqlash","Save Payment":"Toʻlovni saqlash","Save Group":"Guruhni saqlash","Cancel":"Bekor qilish",
  "Edit":"Tahrirlash","Delete":"Oʻchirish","Close":"Yopish","Levels":"Darajalar","Save Prices":"Narxlarni saqlash",
  "First Name":"Ism","Last Name":"Familiya","Phone":"Telefon","Role":"Rol","Name":"Ism","Status":"Holat",
  "Level":"Daraja","Active":"Faol","Inactive":"Nofaol","Notes":"Izohlar","Comments":"Izohlar",
  "All Levels":"Barcha darajalar","All Statuses":"Barcha holatlar","All Types":"Barcha turlar","Payments":"Toʻlovlar",
  "Phone *":"Telefon *","First Name *":"Ism *","Last Name *":"Familiya *","Role *":"Rol *","Student *":"Oʻquvchi *",
  "Group":"Guruh","Test Result":"Test natijasi","Current Level":"Joriy daraja","Address":"Manzil","Grade":"Sinf","School":"Maktab",
  "balance":"balans","Attendance":"Davomat","Exams":"Imtihonlar","History":"Tarix","Save Attendance":"Saqlash",
  "Back":"Orqaga","Profile":"Profil","Activate":"Faollashtirish","Waitlist":"Navbat","Registration":"Roʻyxat",
  "Outstanding Debt":"Qarzdorlik","Revenue":"Daromad","Expected Monthly":"Oylik kutilgan","All-Time Revenue":"Umumiy daromad",
  "Job title":"Lavozim","Job title *":"Lavozim *","Settings":"Sozlamalar",
  "Good morning":"Xayrli tong","Good afternoon":"Xayrli kun","Good evening":"Xayrli kech",
  "Here's what's happening at Tommy Learning Center today.":"Bugun Tommy Learning Center'da nimalar bo'layotganini ko'ring.",

  "To Do List":"Vazifalar","Support":"Qoʻllab-quvvatlash","Notifications":"Bildirishnomalar","Archived":"Arxiv",
  "Restore":"Tiklash","Archive":"Arxivlash","Manage Reasons":"Sabablarni boshqarish",
  "Archive Reasons":"Arxivlash sabablari","Previously Active":"Avval faol boʻlganlar",
  "Leads / Never Active":"Lidlar / Hech faol boʻlmaganlar","Blacklisted":"Qora roʻyxat",
  "All Reasons":"Barcha sabablar","Select a reason…":"Sabab tanlang…","Reason":"Sabab",
  "Comment":"Izoh","Fixed reason — cannot be removed":"Belgilangan sabab — oʻchirib boʻlmaydi",
  "Custom Reasons":"Maxsus sabablar","None.":"Yoʻq.",
  "New reason…":"Yangi sabab…","Blacklist":"Qora roʻyxat",

  "Add Staff Member":"Xodim qoʻshish","Edit Staff Member":"Xodimni tahrirlash",
  "Full access to everything.":"Hamma narsaga toʻliq kirish.",
  "CEO":"CEO","Admin":"Administrator","Manager":"Menejer","Head Admin":"Bosh administrator",
  "Teacher":"Oʻqituvchi","Support Teacher":"Yordamchi oʻqituvchi",
  "All Staff":"Barcha xodimlar","All Roles":"Barcha rollar","All Teachers":"Barcha oʻqituvchilar",

  "High":"Yuqori","Medium":"Oʻrta","Low":"Past","Overdue":"Muddati oʻtgan",
  "Due Today":"Bugun","Due This Week":"Shu hafta","Priority":"Muhimlik",
  "All Priorities":"Barcha muhimliklar","All Due Dates":"Barcha muddatlar",
  "Title":"Sarlavha","Title *":"Sarlavha *","Due Date":"Muddat","Due Date *":"Muddat *",
  "Due Time":"Vaqt","Due Time *":"Vaqt *","Assign To":"Tayinlash",
  "Assign To *":"Tayinlash *","Select member…":"Aʼzo tanlang…",
  "Edit Task":"Vazifani tahrirlash","Delete this task?":"Ushbu vazifani oʻchirish?",
  "Completed":"Bajarildi","Add Task":"Vazifa qoʻshish",

  "By Month":"Oy boʻyicha","By Student":"Oʻquvchi boʻyicha","Collected":"Yigʻilgan",
  "Charged":"Hisoblangan","Gap":"Farq","Pending":"Kutilmoqda","Failed":"Xato",
  "Auto":"Avto","Cash":"Naqd","Card":"Karta","Amount":"Miqdor",
  "Amount *":"Miqdor *","Amount (UZS)":"Miqdor (UZS)","Amount (UZS) *":"Miqdor (UZS) *",
  "Payment Type":"Toʻlov turi","Payment Type *":"Toʻlov turi *",
  "Month covered":"Oy","Month covered *":"Oy *","Date":"Sana",
  "Edit Payment":"Toʻlovni tahrirlash","Delete this payment?":"Ushbu toʻlovni oʻchirish?",
  "All Time":"Hammasi","This Month":"Shu oy","This Week":"Shu hafta",
  "Highest amount":"Eng yuqori miqdor","Lowest amount":"Eng past miqdor",
  "Newest first":"Avval yangi","Oldest first":"Avval eski",
  "Expected":"Kutilgan","Credit (positive)":"Kredit (musbat)",
  "Debt (negative)":"Qarz (manfiy)","Debt (UZS)":"Qarz (UZS)",
  "All Balances":"Barcha balanslar",

  "Edit Lead":"Lidni tahrirlash","Edit Student":"Oʻquvchini tahrirlash",
  "Edit Group":"Guruhni tahrirlash","Enroll Student":"Oʻquvchi qoʻshish",
  "Registration":"Roʻyxatdan oʻtish","Waitlist":"Navbat","Frozen":"Muzlatilgan",
  "Converted":"Oʻtkazilgan","Converted to student":"Oʻquvchiga oʻtkazilgan",
  "Source":"Manba","All Sources":"Barcha manbalar","Phone Numbers":"Telefon raqamlar",
  "Select new group *":"Yangi guruh tanlang *","Move…":"Koʻchirish…",

  "Actor":"Ijrochi","Created by":"Yaratuvchi","All Actors":"Barcha ijrochilar",
  "Assigned by Me":"Men tayinlaganlar","Assigned to":"Tayinlangan","Select…":"Tanlang…",
  "Select priority…":"Muhimlikni tanlang…","Select reason…":"Sabab tanlang…",

  "Description":"Tavsif","Note *":"Izoh *","Photo":"Rasm","Theme":"Mavzu",
  "Duration":"Davomiyligi","Duration *":"Davomiyligi *",
  "Schedule Type":"Jadval turi","Schedule Type *":"Jadval turi *",
  "Start Date":"Boshlanish sanasi","Start Date *":"Boshlanish sanasi *",
  "Start Time":"Boshlanish vaqti","Start Time *":"Boshlanish vaqti *","Days *":"Kunlar *",
  "No available slots":"Boʻsh joy yoʻq","No repeat":"Takrorlanmaydi",
  "Every day":"Har kuni","Every week":"Har hafta",
  "Every 2 weeks":"Har 2 haftada","Every month":"Har oy",
  "Native Language *":"Ona tili *","Level Name":"Daraja nomi",
  "Price (UZS)":"Narx (UZS)","Time":"Vaqt","Time *":"Vaqt *",

  "Deleted.":"Oʻchirildi.","Saved.":"Saqlandi.","Updated!":"Yangilandi!",
  "Student archived.":"Oʻquvchi arxivlandi.","Lead archived.":"Lid arxivlandi.",
  "Error restoring.":"Tiklashda xato.","Error archiving student.":"Arxivlashda xato.",
  "Error saving.":"Saqlashda xato.","Error deleting.":"Oʻchirishda xato.",
  "Error loading group.":"Guruhni yuklashda xato.","Enter a reason.":"Sabab kiriting.",
  "Enter a note.":"Izoh kiriting.","Enter a valid amount.":"Toʻgʻri miqdor kiriting.",
  "Comment required for blacklist.":"Qora roʻyxat uchun izoh talab qilinadi.",
  "Name required.":"Ism talab qilinadi.","Phone required.":"Telefon talab qilinadi.",
  "Select at least one role.":"Kamida bitta rol tanlang.",
  "Password required.":"Parol talab qilinadi.","Student restored.":"Oʻquvchi tiklandi.",
  "Call logged.":"Qoʻngʻiroq qayd etildi.","Comment added.":"Izoh qoʻshildi.",
  "Attendance saved!":"Davomat saqlandi!","Attendance saved.":"Davomat saqlandi.",
  "Delete this comment?":"Ushbu izohni oʻchirish?","Delete this call log?":"Ushbu qoʻngʻiroqni oʻchirish?",
  "Delete this session?":"Ushbu sessiyani oʻchirish?",

  "Fined Students":"Jarimali oʻquvchilar","Absences This Month":"Shu oydagi qoʻqqislar",
  "Absent":"Yoʻq","Final":"Final",
  "By A-Z":"A-Z boʻyicha","By Z-A":"Z-A boʻyicha","Student A→Z":"Oʻquvchi A→Z",
  "Last comment":"Oxirgi izoh",
  "No container":"Konteyner yoʻq","Completion":"Yakunlash"
 }
};
function t(s){ const l=getLang(); if(l==='en'||s==null) return s; const d=I18N[l]; const k=String(s).trim(); return (d && d[k]!=null) ? d[k] : s; }

function translateAll(root){
 const l=getLang(); if(l==='en') return; const d=I18N[l]; if(!d) return;
 const walker=document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
 const nodes=[]; while(walker.nextNode()) nodes.push(walker.currentNode);
 nodes.forEach(n=>{ const raw=n.nodeValue; const key=raw.trim(); if(key && d[key]!=null) n.nodeValue = raw.replace(key, d[key]); });
 (root.querySelectorAll?root.querySelectorAll('[placeholder]'):[]).forEach(e=>{ const k=e.getAttribute('placeholder').trim(); if(d[k]!=null) e.setAttribute('placeholder', d[k]); });
}
let _i18nObserver=null;
function startI18nObserver(){
 if(_i18nObserver || getLang()==='en') return;
 _i18nObserver=new MutationObserver(muts=>{
  muts.forEach(m=>m.addedNodes.forEach(n=>{
   if(n.nodeType===1) translateAll(n);
   else if(n.nodeType===3){ const d=I18N[getLang()]; const k=(n.nodeValue||'').trim(); if(d&&d[k]!=null) n.nodeValue=n.nodeValue.replace(k,d[k]); }
  }));
 });
 _i18nObserver.observe(document.body,{childList:true,subtree:true});
}
function initI18n(){ try{ translateAll(document.body); startI18nObserver(); }catch{} }
if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', initI18n); else initI18n();

function formatCurrency(n) { return '$' + Number(n || 0).toFixed(2); }
// Reorders a stored "First Last" string to "Last First" for display only.
// Underlying strings (teacher/session matching keys) must stay "First Last".
function reverseName(name) {
  if (!name) return name;
  const parts = String(name).trim().split(' ');
  if (parts.length < 2) return name;
  return parts.slice(1).join(' ') + ' ' + parts[0];
}
function formatDate(iso) {
 if (!iso) return '—';
 return new Date(iso).toLocaleDateString('en-US', { month:'short', day:'numeric', year:'numeric' });
}

/* ── Student hover card ── */
let _shcStudentsPromise = null;
let _shcEl = null, _shcShowTimer = null, _shcHideTimer = null;
let _shcMouseX = 0, _shcMouseY = 0;
document.addEventListener('mousemove', e => { _shcMouseX = e.clientX; _shcMouseY = e.clientY; });
function _shcEsc(s) { const d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML; }
function _shcLoadStudents() {
  if (!_shcStudentsPromise) _shcStudentsPromise = apiGet('/api/students').catch(() => []);
  return _shcStudentsPromise;
}
function showStudentHoverCard(el, studentId) {
  clearTimeout(_shcHideTimer);
  clearTimeout(_shcShowTimer);
  _shcShowTimer = setTimeout(async () => {
    const list = await _shcLoadStudents();
    const s = list.find(x => x.id === studentId);
    if (!s || !el.isConnected) return;
    _renderStudentHoverCard(el, s);
  }, 350);
}
function hideStudentHoverCard() {
  clearTimeout(_shcShowTimer);
  clearTimeout(_shcHideTimer);
  _shcHideTimer = setTimeout(() => { _shcEl?.remove(); _shcEl = null; }, 150);
}
function _renderStudentHoverCard(el, s) {
  _shcEl?.remove();
  const name = `${s.lastName} ${s.firstName}`;
  const statusColor = { Active:'#16a34a', Frozen:'#0891b2', Inactive:'#666' }[s.status] || '#666';
  const isDebtor = Number(s.balance || 0) < 0;
  const card = document.createElement('div');
  card.className = 'student-hover-card';
  card.addEventListener('mouseenter', () => clearTimeout(_shcHideTimer));
  card.addEventListener('mouseleave', hideStudentHoverCard);
  card.innerHTML = `
    <div class="shc-name">${_shcEsc(name)} <span class="shc-id">(id: ${_shcEsc(s.id)})</span></div>
    <div class="shc-status" style="color:${statusColor}">${_shcEsc(s.status)}</div>
    ${isDebtor ? `<div class="shc-debtor-badge">Debtor</div>` : ''}
    <hr class="shc-divider">
    <div class="shc-label">Phone</div>
    <div>${s.phone ? '+998 ' + _shcEsc(s.phone) : '—'}</div>
    <hr class="shc-divider">
    <div class="shc-label">Balance</div>
    <div class="shc-balance ${isDebtor ? 'neg' : 'pos'}">${fmtCurrencyUZS(s.balance)}</div>
    <hr class="shc-divider">
    <div class="shc-label">Date added</div>
    <div>${formatDate(s.createdAt)}</div>
    ${s.lastComment ? `
    <hr class="shc-divider">
    <div class="shc-label">Note</div>
    <div class="shc-note">${_shcEsc(s.lastComment.text)}</div>
    <div class="shc-note-meta">${_shcEsc(s.lastComment.actor||'')} · ${_shcEsc(s.lastComment.time||'')}</div>` : ''}
    <hr class="shc-divider">
    <a href="student-profile.html?id=${s.id}" class="shc-link">Go to profile →</a>
  `;
  document.body.appendChild(card);
  const cw = 260, ch = card.offsetHeight;
  let left = _shcMouseX + 16;
  if (left + cw > window.innerWidth - 8) left = Math.max(8, _shcMouseX - cw - 16);
  let top = _shcMouseY + 16;
  if (top + ch > window.innerHeight - 8) top = Math.max(8, window.innerHeight - ch - 8);
  card.style.left = left + 'px';
  card.style.top = top + 'px';
  _shcEl = card;
}
function fmtCurrencyUZS(n) { return (Number(n||0) < 0 ? '−' : '') + Math.abs(Number(n||0)).toLocaleString('ru-RU') + ' UZS'; }

// Groups digits with commas as the user types (400000 -> "400,000"). Read back with parseThousands().
function formatThousandsInput(el) {
  const digits = el.value.replace(/\D/g, '');
  el.value = digits ? Number(digits).toLocaleString('en-US') : '';
}
function parseThousands(value) { return Number(String(value||'').replace(/\D/g, '')) || 0; }

// Signed variant (allows a leading "-") for fields like a manual balance override.
function formatSignedThousandsInput(el) {
  const neg = el.value.trim().startsWith('-');
  const digits = el.value.replace(/\D/g, '');
  el.value = digits ? (neg?'-':'') + Number(digits).toLocaleString('en-US') : (neg ? '-' : '');
}
function parseSignedThousands(value) {
  const s = String(value||'').trim();
  const digits = s.replace(/\D/g, '');
  const n = digits ? Number(digits) : 0;
  return s.startsWith('-') ? -n : n;
}

const AVATAR_COLORS = ['#FF0000','#1D4ED8','#1E6B45','#7C3AED','#A05C00','#0891B2','#BE185D','#D97706'];
function avatarColor(name) {
 let h = 0;
 for (let c of (name||'?')) h = (h<<5)-h+c.charCodeAt(0);
 return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
}
function initials(name) {
 return (name||'?').split(' ').map(w=>w[0]).join('').slice(0,2).toUpperCase();
}

// Page permissions (page = see + manage), plus the finance view-only modifier.
const PAGE_PERMISSIONS = ['dashboard','leads','students','groups','finance','teachers','staff','actions','archived','reminders','manreminders','statistics'];
const ALL_PERMISSIONS = [...PAGE_PERMISSIONS, 'finance_view_only'];
// Sidebar/page feature keys that differ from permission keys.
const PERM_ALIAS = { payments:'finance', settings:'staff' };

function isTeacher() { const s = getSession(); const roles = s && s.roles || [s && s.title || '']; return roles.some(r => String(r).trim().toLowerCase() === 'teacher'); }
function isSupportTeacher() { const s = getSession(); const roles = s && s.roles || [s && s.title || '']; return roles.some(r => String(r).trim().toLowerCase() === 'support teacher'); }
function isAdministration() { const s = getSession(); const roles = s && s.roles || [s && s.title || '']; const adm = ['ceo','head admin','manager','admin']; return roles.some(r => adm.includes(String(r).trim().toLowerCase())); }
function canManageFinance() { return can('finance') && !getPermissions().includes('finance_view_only'); }
// For teacher accounts, a group is "own" when its assigned teacher matches the user's name.
function ownsGroup(g) { const s = getSession(); return !isTeacher() ? true : String(g && g.teacher || '') === (s && s.name || ''); }

function getSession() {
 try { return JSON.parse(sessionStorage.getItem('lc_session') || localStorage.getItem('lc_session') || 'null'); }
 catch { return null; }
}
function setSession(data) {
 const s = JSON.stringify(data);
 sessionStorage.setItem('lc_session', s);
 localStorage.setItem('lc_session', s);
}
function getRole() { const s = getSession(); return s ? (s.title || s.role) : null; }
function getPermissions() { const s = getSession(); return (s && Array.isArray(s.permissions)) ? s.permissions : []; }
const UNIVERSAL_FEATURES = ['reminders'];
function can(feature) {
 if (UNIVERSAL_FEATURES.includes(feature) && getSession()) return true;
 const perms = getPermissions();
 const key = PERM_ALIAS[feature] || feature;
 return perms.includes(key);
}

function requireAuth(requiredFeature) {
 const session = getSession();
 // No session, or a stale session from before tokens existed → force a clean re-login.
 if (!session || !session.token) {
 sessionStorage.removeItem('lc_session'); localStorage.removeItem('lc_session');
 window.location.replace('login.html'); return;
 }
 if (requiredFeature && !can(requiredFeature)) {
 sessionStorage.setItem('lc_access_denied', requiredFeature);
 // Send them to the first section they CAN open. If none, the account is unusable → sign out.
 const fallback = ['dashboard','students','groups','leads','finance','staff','actions','archived']
   .find(f => can(f));
 const pageFor = { dashboard:'index.html', students:'students.html', groups:'groups.html', leads:'leads.html',
   finance:'finance.html', staff:'control.html', actions:'control.html',
   archived:'control.html' };
 if (fallback) window.location.replace(pageFor[fallback]);
 else { sessionStorage.removeItem('lc_session'); localStorage.removeItem('lc_session'); window.location.replace('login.html'); }
 }
}
function logout() {
 sessionStorage.removeItem('lc_session');
 localStorage.removeItem('lc_session');
 window.location.replace('login.html');
}

function logActivity(text, color) {
 const session = getSession();
 apiPost('/api/activity', {
 text, color: color||'',
 actor: session?.name || 'System',
 role: session?.role || ''
 }).catch(() => {});
}

function showToast(message, type) {
 const container = document.getElementById('toastContainer');
 if (!container) return;
 const toast = document.createElement('div');
 toast.className = 'toast ' + (type||'success');
 toast.innerHTML = message;
 container.appendChild(toast);
 setTimeout(() => toast.remove(), 3500);
}

function checkAccessDeniedMessage() {
 const denied = sessionStorage.getItem('lc_access_denied');
 if (denied) {
 sessionStorage.removeItem('lc_access_denied');
 const labels = { payments:'Finance', finance:'Finance', teachers:'Teachers', settings:'Staff', staff:'Staff', groups:'Groups', leads:'Leads', students:'Students', actions:'Actions', archived:'Archived', dashboard:'Dashboard' };
 showToast(`Your role does not have access to ${labels[denied]||denied}.`, 'error');
 }
}

function openModal(id) { document.getElementById(id).classList.add('open'); }
function closeModal(id) { document.getElementById(id).classList.remove('open'); }
document.addEventListener('click', e => {
 if (e.target.classList.contains('modal-overlay')) e.target.classList.remove('open');
});

const NAV_ICONS = {
 dashboard: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>`,
 leads: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>`,
 students: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
 groups: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>`,
 payments: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/></svg>`,
 teachers: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>`,
 classrooms: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>`,
 settings: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.07 4.93l-1.41 1.41M4.93 4.93l1.41 1.41M12 2v2M12 20v2M20 12h2M2 12h2M17.66 17.66l1.41 1.41M4.93 19.07l1.41-1.41"/></svg>`,
 actions: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>`,
 archived: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/></svg>`,
 support: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="4"/><line x1="4.93" y1="4.93" x2="9.17" y2="9.17"/><line x1="14.83" y1="14.83" x2="19.07" y2="19.07"/><line x1="14.83" y1="9.17" x2="19.07" y2="4.93"/><line x1="4.93" y1="19.07" x2="9.17" y2="14.83"/></svg>`,
 todolist: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>`,
 reminders: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>`,
 statistics: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>`,
 vocab: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><path d="M10 8h6M10 12h4"/></svg>`,
 feedback: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
 control: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>`,
};

const IC = {
 plus: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`,
 edit: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`,
 trash: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`,
 search: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`,
 close: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
 check: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
 arrowRight: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>`,
 arrowUp: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>`,
 arrowDown: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>`,
 arrowLeft: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>`,
 refresh: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>`,
 logout: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>`,
 reminders: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>`,
};

function renderSidebar(activePage) {
 const session = getSession();
 if (!session) return;

 const hasBothRoles = isTeacher() && isSupportTeacher();
 const NAV_SECTIONS = [
 { label: null, items: [
   { feature:'dashboard', href:'index.html',      iconKey:'dashboard', label: hasBothRoles ? 'Teaching' : 'Dashboard' },
   { feature:'leads',     href:'leads.html',      iconKey:'leads',     label:'Leads'      },
   { feature:'support',   href:'support.html',    iconKey:'support',   label:'Support'    },
   // The standalone Reminders (admin "all staff tasks") page now lives inside Todolist as a
   // "Team" section in its sidebar, visible there to anyone with manreminders — see todolist.html.
   { feature:'reminders',    href:'todolist.html',   iconKey:'todolist',  label:'Todolist'   },
   // Vocabulary and Portal Codes now live as tabs on students.html itself (see students.html),
   // so this one row covers all three — visible to anyone with 'students' or 'vocab' (a pure
   // Teacher only has 'vocab' and lands straight on the Vocabulary tab there).
   { feature:'_students_or_vocab', href:'students.html', iconKey:'students',
     label: (!can('students') && can('vocab')) ? 'Vocabulary' : 'Students' },
   { feature:'groups',    href:'groups.html',     iconKey:'groups',    label:'Groups'     },
   { feature:'payments',  href:'finance.html',    iconKey:'payments',  label:'Finance'    },
   { feature:'statistics', href:'statistics.html', iconKey:'statistics', label:'Statistics' },
   { feature:'students', href:'party.html', iconKey:'students', label:'Party 🎉', page:'party' },
   // Staff, Archived, Actions, and Feedback now live as tabs on control.html
   // (see control.html) — one combined row, visible to anyone with at least one of those.
   { feature:'_control', href:'control.html', iconKey:'control', label:'Control' },
 ]},
 ];

 const meta = { color: avatarColor(session.name||'?'), badge: 'badge-grey' };
 const roleLabel = (session.roles && session.roles.length > 1) ? session.roles.join(' · ') : (session.title || session.role || 'Staff');
 const navHTML = NAV_SECTIONS.map(section => {
   const links = section.items
     .filter(item => {
       if (item.feature === '_students_or_vocab') return can('students') || can('vocab');
       if (item.page === 'party') return isAdministration(); // CEO / Head Admin / Manager / Admin only
       if (item.feature === '_control') return can('staff') || can('archived') || can('actions') || can('feedback');
       return can(item.feature);
     })
     .filter(item => (item.feature === '_students_or_vocab' || item.feature === '_control') ? true : !(isTeacher() && item.feature === 'students'))
     .filter(item => {
       if (item.feature !== 'payments') return true;
       const r = (session.roles || [session.title || '']).filter(Boolean);
       return !r.some(x => x === 'Head Admin' || x === 'Admin');
     })
     .map(item => {
       const isActive = (item.page ? item.page === activePage : item.feature === activePage)
         || (item.feature === '_students_or_vocab' && activePage === 'students')
         || (item.feature === '_control' && activePage === 'control');
       return `<a href="${item.href}" class="nav-link${isActive?' active':''}"><span class="icon">${NAV_ICONS[item.iconKey]||''}</span><span class="label">${esc(item.label)}</span></a>`;
     }).join('');
   if (!links) return '';
   return `<div class="nav-section">
     ${section.label ? `<div class="nav-label">${esc(section.label)}</div>` : ''}
     ${links}
   </div>`;
 }).join('');

 const sidebarHTML = `
 <a href="index.html" class="sidebar-brand" style="text-decoration:none;display:flex;align-items:center;gap:11px;">
 <img src="logo.png" width="36" height="36" alt="" style="flex-shrink:0;display:block">
 <div>
 <div class="brand-name">Tommy LC</div>
 <div class="brand-sub">Learning Center</div>
 </div>
 </a>
 ${navHTML}
 <div class="sidebar-footer">
 <div class="user-pill" style="margin-bottom:10px">
 <div class="user-avatar" style="background:${meta.color}">${session.avatar||initials(session.name)}</div>
 <div class="user-info">
 <div class="user-name">${reverseName(session.name)}</div>
 <div class="user-role"><span class="badge ${meta.badge}" style="font-size:9px;padding:1px 7px">${roleLabel}</span></div>
 </div>
 </div>
 <button onclick="logout()" style="width:100%;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.10);color:rgba(255,255,255,0.50);border-radius:8px;padding:8px 12px;font-size:12px;font-weight:500;cursor:pointer;font-family:'Inter',sans-serif;transition:all 0.14s;display:flex;align-items:center;justify-content:center;gap:7px;" onmouseover="this.style.background='rgba(255,255,255,0.12)';this.style.color='rgba(255,255,255,0.88)'" onmouseout="this.style.background='rgba(255,255,255,0.06)';this.style.color='rgba(255,255,255,0.50)'">
 ${IC.logout} <span>Sign Out</span>
 </button>
 </div>`;

 const sidebar = document.querySelector('.sidebar');
 if (sidebar) { sidebar.innerHTML = sidebarHTML; translateAll(sidebar); }

 const topbar = document.querySelector('.topbar');
 if (topbar && !document.getElementById('menuToggle')) {
 const toggle = document.createElement('button');
 toggle.id = 'menuToggle';
 toggle.className = 'menu-toggle';
 toggle.innerHTML = '<span></span><span></span><span></span>';
 toggle.onclick = toggleSidebar;
 topbar.insertBefore(toggle, topbar.firstChild);
 }
 if (!document.getElementById('sidebarOverlay')) {
 const overlay = document.createElement('div');
 overlay.id = 'sidebarOverlay';
 overlay.className = 'sidebar-overlay';
 overlay.onclick = closeSidebar;
 document.body.appendChild(overlay);
 }

 injectReminderBell();
 injectLangSwitcher();
 injectFooter();
 checkAccessDeniedMessage();
}

function injectReminderBell() {
 if (document.getElementById('notifBtn')) return;
 let tr = document.querySelector('.topbar-right');
 if (!tr) { tr = document.createElement('div'); tr.className = 'topbar-right'; document.querySelector('.topbar')?.appendChild(tr); }
 if (!tr) return;

 // Inject panel styles once
 if (!document.getElementById('notifStyles')) {
  const s = document.createElement('style');
  s.id = 'notifStyles';
  s.textContent = `
   #notifWrap { position:relative; flex-shrink:0; }
   #notifBtn { display:inline-flex;align-items:center;gap:6px;padding:0 12px;height:34px;border-radius:8px;background:var(--bg,#f5f5f5);color:var(--text,#222);font-size:12px;font-weight:600;font-family:inherit;border:1px solid var(--border,#e0e0e0);cursor:pointer;transition:background .14s;position:relative; }
   #notifBtn:hover { background:var(--border,#e8eaee); }
   #notifBadge { display:none;background:#e74c3c;color:#fff;font-size:10px;font-weight:700;border-radius:20px;min-width:18px;height:18px;line-height:18px;text-align:center;padding:0 4px; }
   #notifPanel { display:none;position:absolute;top:calc(100% + 8px);right:0;width:340px;background:#fff;border:1px solid var(--border,#e0e0e0);border-radius:12px;box-shadow:0 8px 32px rgba(0,0,0,.12);z-index:1000;overflow:hidden; }
   #notifPanel.open { display:block; }
   .notif-panel-head { display:flex;align-items:center;justify-content:space-between;padding:14px 16px 10px;border-bottom:1px solid var(--border,#e8eaee); }
   .notif-panel-head span { font-size:14px;font-weight:700;color:var(--text,#222); }
   .notif-mark-all { font-size:11px;color:#3b5bdb;cursor:pointer;background:none;border:none;font-weight:600;padding:0; }
   .notif-mark-all:hover { text-decoration:underline; }
   .notif-list { max-height:380px;overflow-y:auto; }
   .notif-empty { text-align:center;padding:32px 16px;color:#999;font-size:13px; }
   .notif-item { display:flex;gap:12px;padding:12px 16px;cursor:pointer;transition:background .1s;border-bottom:1px solid var(--border,#f0f0f0); }
   .notif-item:last-child { border-bottom:none; }
   .notif-item:hover { background:#f8f9fa; }
   .notif-item.unread { background:#f0f4ff; }
   .notif-item.unread:hover { background:#e8eeff; }
   .notif-icon { width:34px;height:34px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:16px;flex-shrink:0; }
   .notif-icon.task_assigned { background:#e8f5e9; }
   .notif-icon.task_status  { background:#fff3e0; }
   .notif-icon.new_student  { background:#e8eeff; }
   .notif-icon.new_lead     { background:#f5f0ff; }
   .notif-icon.payment      { background:#e8f5e9; }
   .notif-text { flex:1;min-width:0; }
   .notif-title { font-size:13px;font-weight:600;color:var(--text,#222);line-height:1.3; }
   .notif-body  { font-size:12px;color:#666;margin-top:2px;line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis; }
   .notif-time  { font-size:10px;color:#aaa;margin-top:4px; }
   .notif-dot   { width:7px;height:7px;border-radius:50%;background:#3b5bdb;flex-shrink:0;margin-top:5px; }
   .notif-footer { padding:10px 16px;border-top:1px solid var(--border,#e8eaee);text-align:center; }
   .notif-footer a { font-size:12px;color:#3b5bdb;font-weight:600;text-decoration:none; }
   .notif-footer a:hover { text-decoration:underline; }
  `;
  document.head.appendChild(s);
 }

 const wrap = document.createElement('div');
 wrap.id = 'notifWrap';
 wrap.innerHTML = `
  <button id="notifBtn" onclick="toggleNotifPanel(event)">
   <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
   <span>Notifications</span>
   <span id="notifBadge"></span>
  </button>
  <div id="notifPanel">
   <div class="notif-panel-head">
    <span>Notifications</span>
    <button class="notif-mark-all" onclick="markAllNotifsRead()">Mark all as read</button>
   </div>
   <div class="notif-list" id="notifList"><div class="notif-empty">Loading…</div></div>
   <div class="notif-footer"><a href="reminders.html">View To Do List →</a></div>
  </div>`;
 tr.appendChild(wrap);

 document.addEventListener('click', e => {
  if (!e.target.closest('#notifWrap')) document.getElementById('notifPanel')?.classList.remove('open');
 });
 refreshNotifCount();
}

const NOTIF_ICONS = { task_assigned:'📋', task_status:'🔄', new_student:'👤', new_lead:'🎯', payment:'💰' };

function toggleNotifPanel(e) {
 e.stopPropagation();
 const panel = document.getElementById('notifPanel');
 if (!panel) return;
 const opening = !panel.classList.contains('open');
 panel.classList.toggle('open');
 if (opening) loadNotifPanel();
}

function loadNotifPanel() {
 const list = document.getElementById('notifList');
 if (!list) return;
 apiGet('/api/notifications').then(items => {
  if (!items.length) { list.innerHTML = '<div class="notif-empty">No notifications yet</div>'; return; }
  list.innerHTML = items.map(n => {
   const icon = NOTIF_ICONS[n.type] || '🔔';
   const age = notifAge(n.createdAt);
   return `<div class="notif-item${n.read ? '' : ' unread'}" onclick="openNotif('${n.id}','${n.link||''}')">
    <div class="notif-icon ${n.type}">${icon}</div>
    <div class="notif-text">
     <div class="notif-title">${esc(n.title)}</div>
     ${n.body ? `<div class="notif-body">${esc(n.body)}</div>` : ''}
     <div class="notif-time">${age}</div>
    </div>
    ${n.read ? '' : '<div class="notif-dot"></div>'}
   </div>`;
  }).join('');
  refreshNotifCount();
 }).catch(() => { if (list) list.innerHTML = '<div class="notif-empty">Could not load</div>'; });
}

function notifAge(ts) {
 const d = Math.floor((Date.now() - new Date(ts)) / 1000);
 if (d < 60) return 'Just now';
 if (d < 3600) return Math.floor(d/60) + 'm ago';
 if (d < 86400) return Math.floor(d/3600) + 'h ago';
 return Math.floor(d/86400) + 'd ago';
}

function openNotif(id, link) {
 apiPut(`/api/notifications/${id}/read`, {}).catch(()=>{});
 if (link) window.location.href = link;
 else document.getElementById('notifPanel')?.classList.remove('open');
}

function markAllNotifsRead() {
 apiPut('/api/notifications/read-all', {}).then(() => {
  loadNotifPanel();
  refreshNotifCount();
 }).catch(()=>{});
}

function refreshNotifCount() {
 apiGet('/api/notifications/count').then(d => {
  const badge = document.getElementById('notifBadge');
  if (!badge) return;
  if (d.count > 0) { badge.textContent = d.count > 99 ? '99+' : d.count; badge.style.display = 'inline-block'; }
  else badge.style.display = 'none';
 }).catch(() => {});
}

function refreshReminderCount() { refreshNotifCount(); }

// Live updates via SSE. Call once per page:
//   setupLive(['students','finance'], () => loadData())
// Returns the EventSource so you can close it if needed.
function setupLive(types, cb) {
  const session = getSession();
  if (!session?.token) return null;
  let src;
  let retryMs = 2000;
  function connect() {
    src = new EventSource('/api/events?token=' + encodeURIComponent(session.token));
    src.onmessage = e => {
      try {
        const d = JSON.parse(e.data);
        if (types.includes(d.type)) cb(d);
      } catch {}
    };
    src.onerror = () => {
      src.close();
      setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, 30000);
    };
    src.onopen = () => { retryMs = 2000; };
  }
  connect();
  return { close: () => src && src.close() };
}

function injectFooter() {
 const main = document.querySelector('.main');
 if (!main || document.getElementById('appFooter')) return;
 const f = document.createElement('footer');
 f.id = 'appFooter'; f.className = 'app-footer';
 f.innerHTML = `<span>© ${new Date().getFullYear()} Raxmatovs Family LLC</span>`
   + `<span class="sep">·</span><span>📞 +998 90 404 24 68</span>`
   + `<span class="sep">·</span><span>📍 Sirdaryo city, Uzbekistan str 150</span>`;
 main.appendChild(f);
}

function injectLangSwitcher() {
 if (document.getElementById('langDd')) return;
 let tr = document.querySelector('.topbar-right');
 if (!tr) {
   tr = document.createElement('div');
   tr.className = 'topbar-right';
   document.querySelector('.topbar')?.appendChild(tr);
 }
 if (!tr) return;
 const cur = LANGS[getLang()] || LANGS.en;
 const dd = document.createElement('div');
 dd.className = 'lang-dd'; dd.id = 'langDd';
 dd.innerHTML = `<button class="lang-dd-btn" onclick="toggleLangDd(event)" title="Language">${cur.flag}</button>
 <div class="lang-dd-menu" id="langDdMenu">${Object.entries(LANGS).map(([c,o])=>`<button class="lang-dd-item${getLang()===c?' active':''}" onclick="setLang('${c}')"><span class="flag">${o.flag}</span>${esc(o.name)}</button>`).join('')}</div>`;
 tr.appendChild(dd);
}
function toggleLangDd(e) { e.stopPropagation(); document.getElementById('langDdMenu')?.classList.toggle('open'); }
document.addEventListener('click', e => { const m=document.getElementById('langDdMenu'); if (m && !e.target.closest('#langDd')) m.classList.remove('open'); });

function toggleSidebar() {
 const s = document.querySelector('.sidebar');
 const o = document.getElementById('sidebarOverlay');
 const open = s?.classList.contains('open');
 s?.classList.toggle('open', !open);
 o?.classList.toggle('show', !open);
}
function closeSidebar() {
 document.querySelector('.sidebar')?.classList.remove('open');
 document.getElementById('sidebarOverlay')?.classList.remove('show');
}
document.addEventListener('click', e => {
 if (e.target.closest('.nav-link') && window.innerWidth <= 640) closeSidebar();
});