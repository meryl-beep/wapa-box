Type in the search box (or press `/` to jump to it) and results update as you type. Search is built for the way people actually type:

- **Typos:** "intersteller" finds Interstellar, "shawshnk" finds The Shawshank Redemption.
- **Half-typed words:** "blade run" finds Blade Runner.
- **Acronyms and joined words:** "lotr" finds The Lord of the Rings, "spiderman" finds Spider-Man.
- **Any word order, articles optional:** "rings lord" still finds it.

Matches are ranked (exact title, then start of title, then whole words, then close spellings), the matched letters are underlined, and a strong hit is shown large at the top. Movies and shows are matched against a copy of the library index that wapa-box keeps for ten minutes. Episodes and people come from Jellyfin's own search and are ranked the same way.

Filters can go anywhere in the query, alone or with text:

| Filter | Meaning |
| --- | --- |
| `year:1999`, `year:1990-1999`, `year:90s`, `year:>2010` | Release year or range |
| `genre:horror`, `genre:"science fiction"`, `genre:horror,thriller` | Genre (comma means either) |
| `type:movie`, `type:show`, `type:episode`, `type:person` | Only one kind of result |
| `is:unwatched`, `is:watched`, `is:fav`, `is:resume` | Watch state |
| `rating:7` | Community rating of 7 or more |

The chips on the results page add and remove these filters for you. With an empty search box, the page shows your recent searches, your library's genres, and these filters as examples to tap.

