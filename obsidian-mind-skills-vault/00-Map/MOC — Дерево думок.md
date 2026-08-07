---
type: moc
up: "[[Головна]]"
tags: [map, thoughts]
updated: 2026-08-07
---

# 🌳 Дерево думок

Корінь. Думки ростуть трьома стадіями:

- **seed** — щойно спіймана, ще не думана
- **growing** — уже переписана своїми словами, має 2+ зв'язки
- **evergreen** — сформульована так, що її можна показати іншому без пояснень

---

## Гілки першого рівня

```dataview
LIST
FROM "10-Thoughts"
WHERE contains(up, this.file.link)
SORT file.name ASC
```

---

## Evergreen — ядро мого мислення

```dataview
TABLE WITHOUT ID file.link AS "Думка", up AS "Гілка", updated AS "Оновлено"
FROM "10-Thoughts"
WHERE status = "evergreen"
SORT updated DESC
```

---

## Найзв'язаніші вузли

Це фактичні центри тяжіння вашого мислення — часто не ті, які ви вважаєте головними:

```dataview
TABLE WITHOUT ID file.link AS "Думка", length(file.inlinks) AS "Вхідних", length(file.outlinks) AS "Вихідних"
FROM "10-Thoughts"
SORT length(file.inlinks) DESC
LIMIT 15
```

---

## Свіже за 14 днів

```dataview
LIST
FROM "10-Thoughts"
WHERE created >= date(today) - dur(14 days)
SORT created DESC
```

---

## Глухі кути

Нотатки без вихідних посилань — думка, яка нікуди не веде. Або дозв'язати, або видалити:

```dataview
LIST
FROM "10-Thoughts"
WHERE length(file.outlinks) = 0
```
