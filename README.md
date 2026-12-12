# @local/dsh-strata

Управление локальным сервером инференса [Strata](https://github.com/Niko1221/Strata)
из DeepSeek Harness: кнопка-статус в ряду выбора workspace/mode на главной
странице (запуск/остановка одним кликом, зелёный кружок + токены в секунду),
меню настроек (профиль, автостарт, интервал опроса, CLI, URL сервера).

Подробнее о поведении, конфиге и ограничениях — [docs/DETAIL.md](docs/DETAIL.md).

## Установка

```
# каталог пакета
plugin_manager install_bundle target=<абсолютный путь к этому каталогу>
```

или в GUI: **Plugins → Add plugin** → выбрать каталог. После установки
обновите страницу Web GUI (HMR подхватывает клиентскую половину).

## Конфигурация

Строка `strata` в профильном патче (или меню настроек кнопки):

```yaml
- id: strata
  name: '@local/dsh-strata'
  config:
    profile: ''        # имя профиля из `strata profile list`; пусто — авто
    autoStart: false   # запускать сервер при старте DSH
    # pollMs: 3000, cliPath: '', statusUrl: '',
    # startTimeoutSeconds: 300, stopTimeoutSeconds: 120
```

## Тесты

```
npm test
```

`node --test`, без зависимостей и без сети: юнит-тесты конфига, CLI-обвязки,
контроллера, HTTP-роутов, бут-теста хоста и клиентской половины.

## Лицензия

MIT — см. [LICENSE](LICENSE).