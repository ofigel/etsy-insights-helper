---
type: review
up: "[[Головна]]"
period: weekly
date: {{date:YYYY-MM-DD}}
---

# Огляд тижня {{date:YYYY-[W]ww}}

## Що змінилося в дереві навичок

```dataview
TABLE level, next_step AS "Наступний крок"
FROM "20-Skills"
WHERE updated >= date(today) - dur(7 days)
SORT level DESC
```

## Нові думки за тиждень

```dataview
LIST
FROM "10-Thoughts"
WHERE created >= date(today) - dur(7 days)
```

## Сироти — нотатки без батька

```dataview
LIST
FROM "10-Thoughts" OR "20-Skills"
WHERE !up
```

## Три питання

- Яка навичка цього тижня не використовувалась і починає згасати?
- Яка думка з'явилась двічі з різних боків? (це кандидат на evergreen)
- Що я планував і не зробив — і це вже третій тиждень поспіль?

## Рішення на наступний тиждень

- [ ] 
