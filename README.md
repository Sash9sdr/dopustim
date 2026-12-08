# «Допустим,»

Подарочные газеты с выбором оформления, анкетой, PDF и электронным просмотром.

## Локальный запуск

Из корня репозитория запустите приложение с Python 3.12.

```sh
python app/start-site.py --demo --port 8767 --data .local-data
```

Откройте [локальный каталог](http://127.0.0.1:8767/). Режим `--demo` использует отдельную тестовую базу и локальную почту для адресов в домене `.test`.

Личный кабинет доступен по пути `/account`. Для изменений в его интерфейсе выполните `pnpm install --frozen-lockfile` и `pnpm build` из `app/account`. Сборка обновляет шаблон в `app/newspaper-archive.html`, который Python обслуживает на сервере.

### Проверка пути гостя

Из корня проекта запустите `node ops/check-guest-flow.cjs`. Нужны Google Chrome, Node.js, Playwright (проверено с 1.62.1) и Python в `.venv/bin/python`. Путь к интерпретатору можно задать в `PYTHON`, а к локально установленным модулям Node — в `NODE_PATH`. Для отдельной установки Playwright без изменения зависимостей приложения используйте `npm install --prefix .venv/browser playwright@1.62.1` и `NODE_PATH=.venv/browser/node_modules node ops/check-guest-flow.cjs`.

Проверка поднимает временный сервер на loopback, создаёт два тестовых адреса и открывает главную в мобильном окне браузера. Для книги она вводит почтовый код, для газеты открывает ссылку из локального письма. Витрина и примеры открываются гостю. Проверяются вход до первого вопроса, прямые ссылки, выбранные тема и том, восстановление книжной анкеты после потери сессии, повтор после потери ответа, кабинет и открытие каждого подарка. В режиме `--demo` текст и фото газеты используются без внешней обработки, даже если в окружении есть ключ провайдера.

### Проверка вёрстки газеты

```sh
node ops/check-photo-layout.cjs
python ops/verify-photo-layout.py .local-data/photo-layout-XXXXXX
```

Для первой команды нужны те же Node.js, Playwright, Chrome и Python, что и для проверки пути гостя. Вторая команда принимает каталог, напечатанный первой, и использует Python с `pdfplumber`, `pypdfium2` и Pillow. Пакеты проверки можно поставить в отдельное локальное виртуальное окружение.

В каждом из трёх оформлений проверяются портрет у края, широкая группа, панорама, снимок 130×96 и выпуск без фото. Дополнительно проверяются длинное имя, длинная история с фотографией, снимок к пропущенному ответу и сохранение после имитации отказа анимации. Проверка проходит через витрину, вход и анкету. Она сохраняет PDF и превью из готовых заказов с вымышленными данными. Python проверяет размер A4, границы полос и расположение контрольных меток и собирает листы сравнения.

## Развёртывание на Timeweb Cloud

Пакет для закрытого тестового сайта. В `app/` лежит собранная страница и Python-сервер. Встроенная база создаётся в `/var/lib/dopustim`, где сохраняются аккаунты и выпуски. Рабочие секреты настраиваются на VPS.

### Обновления через GitHub

При изменении `main` GitHub Actions запускает проверку каталога и публикует прошедший её коммит в ветке `deploy`. Таймер `dopustim-release.timer` забирает эту ветку с помощью ключа, который разрешает только чтение этого репозитория. Скрипт переключает приложение на новый коммит и проверяет `/api/session`. При ошибке он возвращает предыдущую версию приложения. Автоматически обновляются файлы из `app/`.

На сервере текущую версию показывает `readlink /opt/dopustim/current`, а журнал обновлений доступен через `sudo journalctl -u dopustim-release.service`. Данные и переменные окружения лежат отдельно от файлов выпуска.

### Вход владельца

На `/admin` действует отдельный вход по ключу доступа (WebAuthn). Сервер разрешает доступ одному адресу из `NEWSPAPER_ADMIN_EMAIL`. Почтовый код клиента не открывает админку. Для первого подключения нужны подтверждённая почта владельца и одноразовый код настройки, выданный с сервера. После подключения можно добавить запасной ключ из админки, подтвердив вход действующим ключом.

Перед включением админки установите зависимости из `requirements.txt` в Python-окружение службы `dopustim.service`. Если зависимости установлены через `pip --target`, укажите этот каталог в `PYTHONPATH` в `app.env`. На уже развёрнутом сервере установите актуальный `ops/pull-release.sh`, чтобы релиз включал `admin_passkey.py`.

Для локальной проверки ключа используйте `--demo --demo-host localhost` и `NEWSPAPER_ADMIN_EMAIL` с адресом на `.test`.

## Домен и сервер

Привяжите тестовый поддомен A-записью к публичному IPv4 сервера. В примерах замените `preview.example.com` и `orders@example.com` реальными значениями. Проверьте доступность 80 и 443 снаружи и используйте ключ для SSH. Порт приложения 8765 обслуживается внутри сервера.

На уже настроенном VPS приложение, Nginx и Certbot установлены. Для подключения домена используйте шаблоны из `/etc/dopustim/templates` и обновите `NEWSPAPER_ORIGIN` в `/etc/dopustim/app.env`. Пока домен не подключён, Nginx слушает только `127.0.0.1:18080`.

Следующие команды предназначены для первичной установки на новом VPS. Выполните их из корня репозитория или папки распакованного пакета.

```sh
sudo apt update
sudo apt install python3 nginx certbot apache2-utils
sudo install -d -m 0755 /opt/dopustim /var/www/dopustim-acme
sudo install -d -m 0700 /etc/dopustim
sudo install -m 0644 app/*.py app/newspaper-archive.html /opt/dopustim/
sudo install -m 0644 dopustim.service /etc/systemd/system/dopustim.service
sudo test -e /etc/dopustim/app.env || sudo install -m 0600 app.env.example /etc/dopustim/app.env
sudoedit /etc/dopustim/app.env
```

Заполните SMTP-учётные данные и новый серверный ключ Polza.ai прямо в `/etc/dopustim/app.env`. При обновлении кода сохраняйте этот файл и `/var/lib/dopustim`.

## Закрытый доступ и HTTPS

Создайте отдельного пользователя для тестового входа через Nginx. Команда с `-c` используется только при первом создании файла. При добавлении следующего пользователя опустите `-c`.

```sh
sudo htpasswd -c /etc/nginx/dopustim.htpasswd reviewer
sudo chown root:www-data /etc/nginx/dopustim.htpasswd
sudo chmod 0640 /etc/nginx/dopustim.htpasswd
sudo install -m 0644 nginx-http.conf /etc/nginx/conf.d/dopustim.conf
sudo nginx -t && sudo systemctl reload nginx
sudo certbot certonly --webroot -w /var/www/dopustim-acme -d preview.example.com
sudo install -m 0644 nginx-https.conf /etc/nginx/conf.d/dopustim.conf
sudo nginx -t && sudo systemctl reload nginx
sudo systemctl daemon-reload
sudo systemctl enable dopustim.service
sudo systemctl restart dopustim.service
```

Для автоматической подхватки продлённого сертификата установите deploy hook Certbot с командой `systemctl reload nginx`. Проверьте `sudo certbot renew --dry-run`.

## Проверка перед выдачей доступа

```sh
sudo systemctl status dopustim.service
curl --fail -H 'Host: preview.example.com' http://127.0.0.1:8765/api/session
curl -s -o /dev/null -w '%{http_code}\n' https://preview.example.com/
curl --fail -u reviewer https://preview.example.com/api/session
```

Вторая команда должна вернуть ответ с `demo: false`. Третья должна вернуть `401` без учётных данных. После входа откройте каталог и проверьте код входа по почте, одну тестовую сборку, скачивание PDF и сохранение выпуска в кабинете. Логи приложения доступны через `sudo journalctl -u dopustim.service`.

На аккаунт можно сохранить до 50 заказов, включая книги и газеты, с общим лимитом 512 МиБ для выпусков и исходных вложений. Для клиентских загрузок сервер оставляет запас свободного места для базы и её журнала.

Чтобы включить проверку вложений книг через ClamAV, запустите `clamd` с локальным Unix-сокетом и укажите его путь в `NEWSPAPER_CLAMD_SOCKET`. Службе `dopustim.service` нужен доступ к сокету. Сервер проверяет исходники при загрузке и перед выдачей администратору. При недоступном сканере операции с вложениями возвращают временную ошибку. Требования к памяти см. в [документации ClamAV](https://docs.clamav.net/Introduction.html).

До платного запуска добавьте серверные черновики и проверку оплаты на сервере, настройте резервные копии вне VPS и проверьте восстановление. До этой проверки используйте закрытый доступ и тестовые анкеты.
