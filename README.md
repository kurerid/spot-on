# Design Compare CLI

Design Compare сравнивает скриншоты запущенного веб-приложения с исходным PNG-макетом и проверяет визуальные регрессии по утверждённому эталону. Инструмент работает через Chromium и пользовательский интерфейс, поэтому подходит для Vue, React, Angular, Svelte и обычных HTML-страниц. Он устанавливается отдельно от приложения и выполняет сравнение локально.

`review` показывает расхождения с макетом. После ручной проверки разработчик может сохранить просмотренный скриншот через `approve` и использовать его для регрессий через `verify`.

## Установка

Нужны Node.js **22.16.0** или новее, npm и Chromium соответствующей версии Playwright. Основная проверенная платформа — Ubuntu/Linux. Для `--headed` и `auth login` требуется графическая сессия.

Выполните из корня репозитория следующие команды.

```bash
npm ci
npm run build
npx playwright install chromium
npm link
design-compare --version
design-compare doctor
```

Если Linux не хватает библиотек Chromium, выполните `npx playwright install-deps chromium` из репозитория. Playwright может запросить повышенные привилегии. Установленный CLI также содержит команду `design-compare install-browser` для загрузки Chromium. `doctor` выводит путь к Playwright и команду установки системных зависимостей при соответствующей ошибке.

Для установки из архива выполните `npm pack` в репозитории и `npm install -g ./design-compare-1.0.0.tgz`. Архив содержит собранный CLI, схему, руководство и примеры с PNG. Локальный архив подходит для установки без публикации в npm registry.

Для обновления связанной установки выполните `npm ci`, `npm run build` и при необходимости `npm link`. Для установки из архива установите новый архив через `npm install -g`. После обновления Playwright выполните `design-compare install-browser`. Команда `npm uninstall -g design-compare` удаляет глобальную регистрацию. Данные находятся в пользовательских XDG-каталогах.

## Быстрый запуск

```bash
design-compare review \
  --url http://localhost:5173/users --reference ./users.png \
  --width 1440 --height 900
```

Добавьте `--full-page` для всей прокручиваемой страницы или `--target "[data-testid='users-table']"` для элемента. По умолчанию захватывается viewport.

Команды `review`, `approve` и `verify` принимают `--config`, `--url`, `--reference`, `--baseline`, `--output-dir`, `--project`, `--name`, `--width`, `--height`, `--target`, `--full-page`, `--headless`, `--headed`, `--profile`, `--storage-state`, `--threshold`, `--max-diff-pixel-ratio`, `--max-diff-pixels`, `--include-aa`, `--environment`, `--verbose` и `--json`. `--browser-sandbox` включает песочницу Chromium, включённую по умолчанию. `--no-browser-sandbox` предназначен для явно выбранной доверенной изолированной среды без поддержки Chromium sandbox.

| Команда | Назначение |
|---|---|
| `design-compare --help` / `--version` | Справка и версия |
| `design-compare init [--output FILE] [--force]` | Записать пример сценария в `design-compare.json` или указанный файл |
| `design-compare doctor [--headed] [--json]` | Проверить Node.js, Playwright, Chromium и доступ к хранилищам |
| `design-compare install-browser` | Установить подходящую сборку Chromium |
| `design-compare review --config FILE` | Сравнить текущий интерфейс с исходным макетом |
| `design-compare approve --config FILE --confirm` | Захватить и сохранить утверждённый скриншот |
| `design-compare approve --config FILE --confirm --from-review REPORT` | Утвердить точные байты ранее просмотренного `actual.png` |
| `design-compare verify --config FILE` | Сравнить текущий интерфейс с утверждённым эталоном |
| `design-compare latest --project NAME --name NAME [--output-dir DIR]` | Получить путь к последнему завершённому `report.json` |
| `design-compare auth login --url URL --profile NAME` | Войти вручную и сохранить изолированное состояние Chromium |
| `design-compare auth list` | Перечислить имена профилей |
| `design-compare auth remove --profile NAME --confirm` | Удалить профиль |

## JSON-сценарии

Генерация заготовки доступна через `design-compare init`. Для автодополнения задайте `$schema` относительно сценария или укажите абсолютный путь к [JSON Schema](schemas/scenario.schema.json). `schemaVersion` обязателен и равен `1`. При выполнении нужен абсолютный HTTP(S) URL или маршрут с `baseUrl`. `review` требует `reference`. Остальные команды используют указанный `baseline` или место в пользовательском хранилище.

```json
{
  "$schema": "./scenario.schema.json",
  "schemaVersion": 1,
  "project": "team-directory",
  "name": "create-user",
  "baseUrl": "http://localhost:5173",
  "url": "/users",
  "reference": "./designs/create-user.png",
  "baseline": "./baselines/create-user.baseline.png",
  "viewport": { "width": 1440, "height": 900 },
  "actions": [
    { "type": "click", "locator": { "testId": "create-user-button" } },
    { "type": "fill", "locator": { "label": "Name", "exact": true }, "value": "Demo User" }
  ],
  "ready": [
    { "locator": { "role": "dialog", "name": "Create user" }, "state": "visible" }
  ],
  "capture": { "mode": "element", "target": { "testId": "create-user-modal" } },
  "comparison": { "threshold": 0.1, "maxDiffPixelRatio": 0.005, "includeAA": false }
}
```

Локатор задаётся через `css`, `testId`, `role` с необязательным `name`, `label` или `text`. `exact` доступен для role, label и text. `index` выбирает совпадение с нуля, `frame` принимает CSS одного iframe. При нескольких совпадениях без индекса операция завершается ошибкой. Режим `element` подходит для модалок, меню, tooltip и компонентов, отображённых через портал. Для модалки с подложкой используйте `viewport`.

Действия выполняются последовательно. `click` и `dblclick` принимают `button`. `fill` принимает строку `value`, `press` — `key`, `selectOption` — строку, один объект `{ "value": "…" }`, `{ "label": "…" }`, `{ "index": 0 }` или их массив. Доступны также `hover`, `check`, `uncheck`, `scrollIntoView` и `waitFor`. Каждое действие принимает `timeout` в миллисекундах. Состояния `ready` и `waitFor` — `visible`, `hidden`, `attached`, `detached`. Для ожидания текста укажите локатор `text`.

По умолчанию используется Chromium в headless-режиме, viewport 1440 × 900, device scale factor 1, locale `en-US`, timezone `UTC`, светлая тема, reduced motion и таймауты 10 с для операций и 30 с для навигации. Все параметры браузера указаны в [схеме](schemas/scenario.schema.json). Захват по умолчанию использует CSS-пиксели, отключает анимации, скрывает текстовый курсор и ждёт шрифты и подходящие `img`. `capture.waitForFonts` и `capture.waitForImages` позволяют управлять ожиданиями.

`fixedTime` принимает дату ISO 8601 с часовым поясом. Playwright фиксирует время, возвращаемое `Date`, а таймеры продолжают идти. Mocks задаются в `mocks` через URL glob с `method`, `status` и одним из `json` или `fixture`. Для fixture можно задать `contentType`. Срабатывает первое правило, совпавшее по URL и методу. При активных mocks Playwright блокирует service workers, чтобы запрос был виден перехватчику. Моки, число срабатываний и фиксированное время отражаются в отчёте. Действия через интерфейс могут отправлять реальные запросы и изменять данные приложения. Используйте изолированный тестовый аккаунт и тестовое окружение.

## Приоритеты и хранение

Приоритет от высшего к низшему — аргументы CLI, переменные окружения, сценарий, глобальная конфигурация, встроенные значения. Поля `viewport`, `browser` и `comparison` объединяются по ключам. `capture`, `auth` и массивы заменяются целиком при задании в более приоритетном слое. Например, `"actions": []` очищает глобальный список действий. `--target` устанавливает весь блок `capture`.

Файловые пути в JSON разрешаются от каталога соответствующего JSON. CLI и переменные окружения используют текущий рабочий каталог. Массив `mocks` сохраняет относительные пути своего слоя. Абсолютные пути считаются внешними путями пользователя.

Глобальная конфигурация имеет вид `{ "schemaVersion": 1, "defaults": { "browser": { "locale": "ru-RU" } } }`. В `defaults` доступны поля сценария.

| Каталог | Путь при отсутствии абсолютного XDG-значения | Переопределение |
|---|---|---|
| Конфигурация | `~/.config/design-compare/config.json` | `DESIGN_COMPARE_CONFIG_DIR`, `DESIGN_COMPARE_GLOBAL_CONFIG` |
| Эталоны и авторизация | `~/.local/share/design-compare/projects/` и `auth/` | `DESIGN_COMPARE_DATA_DIR` |
| Запуски | `~/.local/state/design-compare/results/` | `DESIGN_COMPARE_STATE_DIR`, `DESIGN_COMPARE_OUTPUT_DIR` |
| Временное хранилище | `~/.cache/design-compare/temporary/` | `DESIGN_COMPARE_CACHE_DIR` |

Учитываются `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` и `XDG_CACHE_HOME`. Флаг `--output-dir` указывает корень, а каждый запуск сохраняется в `<root>/<project>/<name>/<runId>/`. Эталон по умолчанию сохраняется как `projects/<project>/<name>/approved.png`. Имена проекта, сценария и профиля состоят из латинских букв, цифр, дефиса и подчёркивания и начинаются с буквы или цифры.

Дополнительные переменные с префиксом `DESIGN_COMPARE_` — `SCENARIO`, `URL`, `REFERENCE`, `BASELINE`, `WIDTH`, `HEIGHT`, `HEADLESS`, `BROWSER_SANDBOX`, `AUTH_PROFILE`, `STORAGE_STATE`, `THRESHOLD`, `MAX_DIFF_PIXEL_RATIO`, `MAX_DIFF_PIXELS`, `INCLUDE_AA`, `ENVIRONMENT`. Для логических переменных допустимы `true`, `false`, `1` и `0`.

## Авторизация

```bash
design-compare auth login --url http://localhost:5173/login --profile frontend-local
design-compare review --config scenario.json --profile frontend-local
design-compare auth list
```

Войдите в открывшемся изолированном окне и введите `SAVE` в терминале. Для изменения существующего профиля добавьте `--replace`. Выберите отдельные имена профилей для приложений и окружений. Сценарий принимает `auth.profile` либо `auth.storageState`. Опциональное поле `auth.expectedUrl` проверяет полный конечный URL после действий и ожиданий. При отсутствии маршрута, однозначно подтверждающего вход, используйте `ready` с элементом авторизованной страницы.

`storageState` переносит cookies, localStorage и, при записи через встроенный `auth login`, IndexedDB. Для sessionStorage и состояния в памяти вкладки нужен специфичный для приложения процесс входа. На Linux профили создаются с правами `0600` в каталоге `0700`. Скриншоты могут содержать конфиденциальную информацию. Храните профили и чувствительные отчёты вне Git и общих каталогов, а токены и пароли — вне JSON-сценариев. URL в отчёте сохраняется без query и fragment. При `fill` значения отсутствуют в диагностике действий, но введённые данные могут быть видны на самом скриншоте.

## Review, approve и verify

```bash
design-compare review --config scenario.json --json
design-compare approve --config scenario.json --confirm --from-review /path/to/report.json
design-compare verify --config scenario.json --environment strict --json
```

Перед `approve` откройте `report.html` и проверьте `actual.png`. `--from-review` проверяет идентичность сценария, отпечаток захвата, размеры и SHA-256 файла. Без `--from-review` команда делает новый скриншот. `--confirm` защищает от случайного вызова. Ручная проверка остаётся ответственностью разработчика. Для обновления существующего эталона нужны `--confirm --replace`. CLI проверяет принадлежность старого эталона и защищает исходный макет и его файловые алиасы от записи.

Эталон — обычный PNG с записью об утверждении внутри файла. Запись включает дату, версию инструмента, версию Chromium, платформу, параметры viewport и захвата, SHA-256 исходных байтов скриншота и отпечаток конфигурации. PNG и запись об утверждении публикуются одной атомарной операцией. Редакторы изображений могут удалить метаданные при пересохранении. Если процесс аварийно завершился и оставил каталог `<baseline>.lock`, проверьте, что процесс записи остановлен, перед удалением пустого каталога блокировки. Для безопасного первого создания файла хранилище должно поддерживать жёсткие ссылки.

`verify` проверяет только утверждённый эталон. `--environment warn` по умолчанию сохраняет отличия окружения в предупреждениях и продолжает сравнение. `strict` при отличии завершает выполнение кодом 2, `ignore` пропускает проверку совместимости. Проверка целостности и идентификатора сценария выполняется в любом режиме. Пороги сравнения можно менять отдельно от условий захвата. В отпечаток захвата входят параметры браузера, URL, локаторы, форма действий, правила моков и фиксированное время. Значения `fill` и содержимое ответов моков исключены из отпечатка.

## Отчёты и метрики

| Файл | Содержимое |
|---|---|
| `reference.png` | Копия исходного макета или утверждённого эталона |
| `actual.png` | Снятый скриншот |
| `diff.png` | Красные различия, серо-синие исключения, фиолетовая область только эталона, бирюзовая область только фактического изображения |
| `overlay.png` | Наложение с равными весами |
| `report.json` | Версионированный отчёт с метриками, предупреждениями, ошибками и относительными именами артефактов |
| `report.html` | Локальный просмотр рядом, переключение изображений, масштаб 1:1 и регулировка прозрачности |
| `diagnostic.png` | Скриншот при достижимой странице и ошибке выполнения |

Различайте `executionStatus`, `comparisonStatus` и `comparison.withinTolerance`. Результат `different` возможен в пределах допустимых порогов. Разные размеры всегда дают `different`. Отчёт без выполненного сравнения содержит `comparisonStatus: "not-run"` и не содержит фиктивных метрик. В режиме `--json` stdout содержит один JSON-объект. Прогресс `--verbose` пишется в stderr.

`threshold` задаёт чувствительность Pixelmatch к цвету отдельного пикселя. `maxDiffPixelRatio` и `maxDiffPixels` задают предел доли и количества различий. При двух пределах должны выполняться оба. Если оба опущены, действует предел доли 0,005. `includeAA` включает различия сглаживания. `diffPercentage` равен `differentPixels / comparedPixels × 100`.

Изображения выравниваются верхними левыми углами с исходными размерами. Общая прямоугольная область участвует в попиксельном сравнении. `uncomparedPixels` считает пиксели, имеющиеся только в одном PNG. `totalPixels` равен площади объединения. Пустые углы диагностического холста остаются прозрачными. При превышении лимита холста доступны исходные PNG и метрики области перекрытия.

`comparison.ignoreRegions` задаёт прямоугольники `x`, `y`, `width`, `height` и `reason` в пикселях захваченного изображения. Координаты отсчитываются от его левого верхнего угла с учётом `capture.scale`. Прямоугольники обрезаются границами общей области. Их пересечения учитываются однократно, исключённые пиксели отсутствуют в знаменателе. Полное исключение общей области является ошибкой конфигурации. Причины исключений видны в обоих отчётах.

| Код | Результат |
|---|---|
| `0` | Операция успешна. Для `review` допустимы любые визуальные различия при сформированном отчёте |
| `1` | `verify` успешно выполнен и выявил превышение порогов или разные размеры |
| `2` | Ошибка настройки, запуска, чтения, записи или строгой проверки окружения |

## Примеры и воспроизводимость

В репозитории запустите демо-приложение через `npm run demo`. В другом терминале выполните команды ниже. Демо содержит собственные локальные данные и иллюстративные PNG.

```bash
design-compare review --config examples/page.json
design-compare review --config examples/modal.json --json
design-compare review --config examples/mocked-data.json
design-compare auth login --url http://127.0.0.1:4173/login --profile demo-local
design-compare review --config examples/authenticated-page.json
```

В примерах также есть `full-page.json`, `component.json`, `dropdown.json` и `masked-regions.json`. Из распакованного архива демо запускается через `node scripts/demo.mjs`.

Для сопоставимых результатов сохраняйте версии Chromium и ОС, шрифты, viewport, масштаб, locale, timezone и тему. Для динамических состояний задавайте явные ожидания и тестовые данные. Захват ждёт HTML-изображения в целевом элементе или видимой части страницы, а при full-page также eager-изображения ниже viewport. Для offscreen lazy-изображений выполните прокрутку действиями. CSS-фоны, видео, canvas и внешние виджеты могут потребовать дополнительного признака готовности приложения.

Ограничения — входные изображения PNG до 80 МиБ, до 16 384 пикселей на сторону и до 16 млн пикселей на изображение. JSON-конфигурации ограничены 1 МиБ, fixtures — 8 МиБ на файл, storageState — 16 МиБ. Поведение рендеринга между операционными системами и наборами шрифтов может различаться. Автоматически группированные области diff, DOM-маски и цепочки вложенных локаторов отсутствуют в первой версии.

Макет может содержать ошибки и отклонения от UI Kit. Процент различий помогает найти изменения, а корректность интерфейса и согласованные дизайнерские решения оценивает разработчик.

## Архитектура и разработка

| Модуль | Ответственность |
|---|---|
| `src/cli/` | Команды Commander, обработка stdout/stderr и диагностика |
| `src/config/` | Контракт Zod, загрузка слоёв, валидация и генерация JSON Schema |
| `src/browser.ts`, `src/auth.ts` | Сценарии Playwright, PNG-захват и изоляция профилей |
| `src/png.ts`, `src/comparison.ts` | PNGJS, проверка ограничений, Pixelmatch и визуализации |
| `src/baseline.ts`, `src/files.ts` | SHA-256, метаданные, файловые блокировки и атомарные записи |
| `src/run.ts`, `src/report.ts` | Выполнение режимов, артефакты и локальные отчёты |
| `tests/`, `examples/`, `schemas/` | Тесты, демонстрационные сценарии и схема |

`npm run typecheck` проверяет строгий TypeScript. `npm test` собирает проект и запускает unit-тесты и интеграционные тесты на локальном HTTP fixture с реальным Chromium. `npm pack --dry-run` показывает состав пакета. Для coding-агентов есть отдельное [руководство](docs/agent-usage.md).
