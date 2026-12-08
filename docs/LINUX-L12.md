# L12 és a Linux devadmin (php -S) — üzemeltetési jegyzet

A `dsh-devadmin` Linux-ága a telepített PHP CLI beépített szerverét használja
(`php -S`), projektenként. A state/logok a repo `state/dev-linux/` alatt vannak;
a felület ugyanaz, mint Windowson (`/devadmin/`).

## Jelenleg felismert projektek

- `/mnt/fagylalt/Herd/jelentkezes-redirect` → `http://127.0.0.1:8000/` (HTTP 200)
- `/mnt/fagylalt/Herd/termeszetgyogyaszoktatas-L12/public` → `http://127.0.0.1:8001/`
  (a L12 jelenleg HTTP 500, lásd lent)

Indítás/leállítás: a devadmin felület gombjai, vagy a plugin `handleAction`
`start`/`stop`/`restart` akciója.

## A L12 500 oka (2026-12-08)

A Laravel log:

```
local.ERROR: could not find driver
(Connection: mysql, Host: 127.0.0.1, Port: 3306,
 Database: l12_prod_20261108, SQL: select * from `products` ...)
```

Két hiányzó dolog:

1. **`pdo_mysql`** nincs a PHP-ban (`php -m` csak `PDO`, `pdo_sqlite`).
   Telepítés: `sudo dnf install -y php-mysqlnd`
   Ellenőrzés: `php -m | grep -i pdo_mysql`
2. **Nincs MySQL/MariaDB a 3306-on** (`ss -ltn | grep 3306` üres).
   Telepítés/indítás:
   ```bash
   sudo dnf install -y mariadb-server
   sudo systemctl enable --now mariadb
   ```
   Ezután importálni kell a `l12_prod_20261108` adatbázist, és a L12 `.env`
   `DB_HOST/DB_PORT/DB_DATABASE/DB_USERNAME/DB_PASSWORD` értékeit ellenőrizni.

A `php -S` szerver a devadminból a host processz gyermekeként indul, ezért a
`/tmp` írható; a korábbi `tempnam()` hiba a sandboxos mérés mellékhatása volt.

## A devadmin Linux-ág korlátai

- nincs Caddy/php-fpm reverse proxy, nincs hosts-bejegyzés: a projekt a
  `127.0.0.1:<port>` címen érhető el;
- a PHP-verzióváltás a rendszer csomagkezelőjén keresztül megy, a felület
  `php-use`/`php-install` akciója ezt kimondja és nem telepít;
- a `site-save` a `.dsh/dev.yaml` kézi szerkesztését javasolja;
- a `start` a felismert projekteket indítja, a `stop` az összeset állítja le.

## Tesztek

- `plugins/dsh-devadmin/test/linux.test.mjs` — 2/2
- `python3 -m unittest discover -s tests -p 'test_share_history.py'` — 8/8
