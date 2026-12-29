# HTTP API

Every route except `/healthz` and `/metrics` needs a [caller's token](service.md#who-may-call).

| Route | Purpose |
|---|---|
| `POST /v1/translations` | Submit a document; returns its blocks, their source ranges and known results |
| `GET /v1/translations/{id}/events` | Server-sent events: a snapshot, then live results |
| `PUT /v1/translations/{id}/focus` | Replace what this reader has on and near the screen |
| `POST /v1/translations/{id}/retranslate` | Translate chosen blocks again |
| `DELETE /v1/translations/{id}?reader=` | Leave |
| `DELETE /v1/documents?library=` | Erase the owner's documents of a library and their translations |
| `GET /v1/usage` | Limits, cost by day and the newest requests, in numbers only |

Submitting the same document again joins the same translation and pays for nothing
twice.

Erasing also ends the open streams of that library and discards replies in progress. It
answers 204 once the text is gone from the database and its write-ahead log, also when
there was none, and 503 when the request must be repeated. Stop submitting documents of
the library first: a later submission stores it again. Translations that no remaining
document of the owner uses go too. The numbers in `/v1/usage` stay, and so does whatever
the model provider or a copy of the disk keeps.

Without a call, versions and unused translations go 90 days after their last use, and
documents 180 days after they were last opened. A database made before this route existed
can hold older deleted text in free pages: stop the service and run `VACUUM` on it once.
