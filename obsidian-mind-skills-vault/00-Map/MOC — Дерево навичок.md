---
type: moc
up: "[[Головна]]"
tags: [map, skills]
updated: 2026-08-07
---

# 🛠 Дерево навичок

Корінь дерева компетенцій. Гілки ростуть через поле `up` у кожній нотатці-навичці.

## Гілки першого рівня

```dataview
LIST
FROM "20-Skills"
WHERE contains(up, this.file.link)
SORT file.name ASC
```

---

## Повна карта: усе за рівнями

```dataview
TABLE WITHOUT ID
  file.link AS "Навичка",
  level AS "Рівень",
  target_level AS "Ціль",
  up AS "Гілка",
  last_used AS "Востаннє"
FROM "20-Skills"
SORT level DESC, file.name ASC
```

---

## Розрив між поточним і цільовим рівнем

Тут видно, куди насправді йде час найближчі місяці:

```dataview
TABLE WITHOUT ID
  file.link AS "Навичка",
  level AS "Зараз",
  target_level AS "Треба",
  (target_level - level) AS "Розрив"
FROM "20-Skills"
WHERE target_level > level
SORT (target_level - level) DESC
```

---

## Навички за доменами

```dataview
TABLE rows.file.link AS "Навички", length(rows) AS "К-сть"
FROM "20-Skills"
GROUP BY tags AS "Домен"
SORT length(rows) DESC
```

---

## Рівень 4–5: те, чим можна заробляти і чого можна навчати

```dataview
LIST
FROM "20-Skills"
WHERE level >= 4
SORT level DESC
```

## Рівень 0–1: сира зона

Список має бути коротким. Якщо він росте швидше за рівні 3+, ви колекціонуєте
наміри, а не навички.

```dataview
LIST
FROM "20-Skills"
WHERE level <= 1
```
