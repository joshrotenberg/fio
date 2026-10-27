(ns health
  "One line per check on whether fio is working: the capo, the watch loop, workers, the queue,
  recent failures, proposals waiting, and on this machine the worker process and its work dir.
  Each check is :ok, :warn or :fail; the task exits 1 when any check fails."
  (:require [babashka.fs :as fs]
            [babashka.http-client :as http]
            [babashka.process :refer [shell]]
            [cheshire.core :as json]
            [clojure.string :as str]))

(defn- env-num [k default]
  (or (some-> (System/getenv k) parse-long) default))

(defn- now [] (System/currentTimeMillis))

(defn- ago
  "Minutes since a millisecond timestamp, as a short phrase."
  [ms]
  (let [m (quot (- (now) ms) 60000)]
    (cond (< m 1) "just now"
          (< m 120) (str m " min ago")
          :else (str (quot m 60) " h ago"))))

(defn- get-json
  "GET a capo path; returns {:ok body :ms latency} or {:error msg}."
  [{:keys [url token]} path]
  (let [t0 (now)]
    (try
      (let [res (http/get (str url path)
                          {:headers (if token {"Authorization" (str "Bearer " token)} {})
                           :timeout 30000
                           :throw false})]
        (if (<= 200 (:status res) 299)
          {:ok (json/parse-string (:body res) true) :ms (- (now) t0)}
          {:error (str "HTTP " (:status res))}))
      (catch java.net.ConnectException _ {:error "connection refused"})
      (catch Exception e {:error (or (ex-message e) (.getSimpleName (class e)))}))))

(defn- check [level name msg] {:level level :check name :message msg})

(defn- capo-check [ctx]
  (let [{:keys [ok ms error]} (get-json ctx "/api/status")]
    (if error
      [(check :fail "capo" (str (:url ctx) " did not answer: " error)) nil]
      [(check :ok "capo" (str (get-in ok [:capo :provider]) "/" (get-in ok [:capo :model])
                              ", " (:messages ok) " messages, " ms " ms"))
       ok])))

(defn- watch-check
  "Warns when the last tick is older than FIO_HEALTH_TICK_MIN (default 25); set it to
  2.5 times the capo's FIO_WATCH_MINUTES."
  [{:keys [ok error]}]
  (let [limit (env-num "FIO_HEALTH_TICK_MIN" 25)]
    (cond
      error (check :fail "watch" error)
      (nil? (:last ok)) (check :warn "watch" "no tick since the capo started (loop off, or just restarted)")
      :else (let [at (get-in ok [:last :at])
                  mins (quot (- (now) at) 60000)
                  err (get-in ok [:last :error])
                  n (count (get-in ok [:last :candidates]))]
              (cond
                err (check :warn "watch" (str "last tick " (ago at) " reported: " err))
                (> mins limit) (check :warn "watch" (str "last tick " (ago at) " (over " limit " min)"))
                :else (check :ok "watch" (str "last tick " (ago at) ", " n " candidates")))))))

(defn- worker-checks [ctx]
  (let [{:keys [ok error]} (get-json ctx "/api/jobs?limit=200")]
    (if error
      [(check :fail "workers" error)]
      (let [{:keys [jobs workers live]} ok
            live-set (set live)
            live-ws (filter (fn [w] (live-set (:id w))) workers)
            queued (filter (fn [j] (= "queued" (:status j))) jobs)
            running (filter (fn [j] (= "running" (:status j))) jobs)
            hour-ago (- (now) 3600000)
            failed (filter (fn [j] (and (= "failed" (:status j))
                                        (> (or (:finished_at j) 0) hour-ago)))
                           jobs)
            oldest (when (seq queued) (apply min (map :created_at queued)))
            queue-limit (env-num "FIO_HEALTH_QUEUE_MIN" 30)]
        [(cond
           (seq live-ws)
           (check :ok "workers" (str (count live-ws) " live ("
                                     (str/join ", " (map (fn [w] (str (:id w) " " (:running w) "/" (:max_jobs w))) live-ws))
                                     ")"))
           (seq queued) (check :fail "workers" (str "no live worker and " (count queued) " job(s) queued"))
           :else (check :warn "workers" "no live worker (nothing queued)"))
         (cond
           (and oldest (> (- (now) oldest) (* queue-limit 60000)))
           (check :warn "queue" (str (count queued) " queued, oldest " (ago oldest) "; " (count running) " running"))
           :else (check :ok "queue" (str (count queued) " queued, " (count running) " running")))
         (if (seq failed)
           (check :warn "failures"
                  (str (count failed) " failed in the last hour: "
                       (str/join "; " (map (fn [j] (str (subs (:id j) 0 8) " " (:kind j) " "
                                                        (first (str/split-lines (or (:error j) "")))))
                                           (take 3 failed)))))
           (check :ok "failures" "none in the last hour"))]))))

(defn- proposal-check [{:keys [ok error]}]
  (if error
    (check :fail "proposals" error)
    (let [open (filter (fn [w] (= "proposed" (:status w))) (:work ok))
          oldest (when (seq open) (apply min (map :created_at open)))]
      (check :ok "proposals"
             (if (seq open)
               (str (count open) " waiting for you, oldest " (ago oldest))
               "none waiting")))))

(defn- local-worker-check []
  (let [out (try (:out (shell {:out :string :continue true} "pgrep" "-fl" "src/worker/main.ts"))
                 (catch Exception _ ""))
        lines (remove str/blank? (str/split-lines (or out "")))]
    (if (seq lines)
      (check :ok "local worker" (str (count lines) " process(es) running"))
      (check :warn "local worker" "no worker process on this machine"))))

(defn- dir-gb [dir]
  (let [bytes (reduce + 0 (map (fn [f] (fs/size f))
                                (filter fs/regular-file? (fs/glob dir "**" {:hidden true}))))]
    (/ (Math/round (* 10.0 (/ bytes 1073741824.0))) 10.0)))

(defn- work-dir-check []
  (let [dir (or (System/getenv "FIO_WORK_DIR") "data/work")]
    (if-not (fs/exists? dir)
      (check :ok "work dir" "none on this machine")
      (let [gb (dir-gb dir)
            kept (count (fs/glob dir "*/*.jobs/*/.fio-keep-until" {:hidden true}))
            limit (env-num "FIO_HEALTH_WORK_GB" 20)]
        (check (if (> gb limit) :warn :ok) "work dir"
               (str gb " GB in " dir (when (pos? kept) (str ", " kept " kept worktree(s) from failed jobs"))))))))

(defn- pause-check
  "Warns while fio is paused: nothing new starts until it resumes."
  [status]
  (when-let [p (:pause status)]
    (when (:paused p)
      (check :warn "pause"
             (str "paused since " (str (java.time.Instant/ofEpochMilli (:since p)))
                  (if (:until p) (str ", until " (java.time.Instant/ofEpochMilli (:until p))) ", until resumed")
                  (when (seq (:reason p)) (str ": " (:reason p))))))))

(defn run
  "All checks. ctx is {:url :token}. Returns the list of checks."
  [ctx]
  (let [[capo status] (capo-check ctx)]
    (concat [capo]
            (when-let [p (pause-check status)] [p])
            (when status
              (let [watch (get-json ctx "/api/watch")]
                (concat [(watch-check watch)]
                        (worker-checks ctx)
                        [(proposal-check watch)])))
            [(local-worker-check) (work-dir-check)])))

(defn print-checks
  "Print the checks and return the exit code: 1 when any failed."
  [checks as-json]
  (if as-json
    (println (json/generate-string {:at (now) :checks checks}))
    (doseq [{:keys [level check message]} checks]
      (println (format "%-5s %-13s %s" (name level) check message))))
  (if (some (fn [c] (= :fail (:level c))) checks) 1 0))
