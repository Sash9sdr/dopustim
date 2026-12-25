"""Synthetic-only integration checks for the two-pass newspaper editor (no credentials or network)."""
import json
import sys
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0,str(Path(__file__).resolve().parents[1] / "app"))
import newspaper_text as nt


def issue(theme="hogwarts", **more):
    answers = {"name":"Тестовый выпуск","people":"Анна\nБорис","occasion":"Новый год",
               "hobbies":"Анна — печёт булочки с корицей\nБорис — собирает модели трамваев",
               "memory":"Анна собирает ракушки. В гости зашёл Егор.",
               "wish":"Всем хорошего года!","sender":"От редакции"}
    return {"edition":theme, "subject":"group", "occasionType":"new-year", "answers":{**answers,**more}}


def answer(data):
    return {"choices":[{"message":{"content":json.dumps(data,ensure_ascii=False)}}]}


class Provider:
    def __init__(self, fail="", final_memory=None):
        self.calls = []
        self.fail = fail
        self.final_memory = final_memory
        self.payloads = []

    def request(self,url,payload,**options):
        assert url==nt.CHAT_API
        self.payloads.append(payload)
        structured = payload["response_format"]["json_schema"]
        inputs = json.loads(payload["messages"][-1]["content"])
        self.calls.append((structured["name"],inputs,options))
        if structured["name"]=="newspaper_copyedit":
            editorial = inputs["answers"].copy()
            if "memory" in editorial:
                editorial["memory"] = self.final_memory or "Анна рисует лодки акварелью. Борис мастерит бумажный трамвай."
            return answer(editorial)
        if self.fail=="malformed":
            return answer({"entries":[]})
        if self.fail=="http_error":
            raise HTTPError(url,429,"rate",{},None)
        if self.fail=="timeout":
            raise TimeoutError("synthetic")
        entries = []
        for participant in inputs["participants"]:
            pid = participant["id"]
            src, output = (("лодки акварелью","Звёзды просят нарисовать для них лодки акварелью: им тоже хочется на воду.")
                           if pid=="p1" else ("бумажный трамвай","Бумажный трамвай получит новый маршрут: к самому праздничному столу."))
            if self.fail == "crosswire" and pid == "p1":
                src = "бумажный трамвай"  # belongs exclusively to p2
            entries.append({"id":pid,"text":output,"evidence":src})
        return answer({"entries":entries[::-1]})


class Tests(unittest.TestCase):
    def test_second_pass_uses_actual_edited_print_copy_only(self):
        for theme in nt.EDITORIAL_VOICES:
            with self.subTest(theme=theme):
                provider=Provider(); budget=[]
                result=nt.edit_answers(provider,issue(theme),reserve=lambda:budget.append("copy"),
                                      reserve_horoscope=lambda:budget.append("closing"))
                self.assertEqual(["copy","closing"],budget)
                self.assertEqual(["newspaper_copyedit","newspaper_horoscope"],[c[0] for c in provider.calls])
                _,second,options=provider.calls[-1]
                self.assertGreater(options["timeout"],0); self.assertLessEqual(options["timeout"],30)
                participants=second["participants"]
                self.assertEqual([p["id"] for p in participants],["p1","p2"])
                self.assertEqual(set(participants[0]),{"id","facts"})
                text=json.dumps(second,ensure_ascii=False)
                for forbidden in ("Егор","Анна","Борис","ракушки","От редакции","Новый год","Тестовый выпуск"):
                    self.assertNotIn(forbidden,text)
                self.assertIn("лодки акварелью",str(participants[0]["facts"]))
                self.assertNotIn("трамвай",str(participants[0]["facts"]))
                self.assertIn("бумажный трамвай",str(participants[1]["facts"]))
                self.assertIn("лодки акварелью",result["answers"]["memory"])
                actual=result["horoscope"]["entries"]
                self.assertEqual([p["name"] for p in actual],["Анна","Борис"])
                self.assertTrue(actual[0]["text"].startswith("Звёзды просят"))
                self.assertTrue(actual[1]["text"].startswith("Бумажный трамвай"))
                self.assertNotIn("evidence",actual[0])


    def test_completed_issue_articles_and_private_data_boundary(self):
        for theme in nt.EDITORIAL_VOICES:
            with self.subTest(theme=theme):
                provider=Provider(final_memory=(
                    "Борис мастерит бумажный трамвай. Анна рисует лодки акварелью. "
                    "Анна пишет на person@example.test. Борис звонит по +7 (999) 876-54-32."))
                body=issue(theme, memory="Анна считает мармеладных медведей.",sender="postmaster@example.test")
                result=nt.edit_answers(provider,body,reserve=lambda:None)
                second=provider.calls[-1][1]
                articles=second["newspaper"]
                self.assertIsInstance(articles,list)
                memory=next(block for block in articles if block["section"]=="memory")
                excerpts=[(row.get("id"),row["text"]) for row in memory["excerpts"]]
                self.assertIn("бумажный трамвай"," ".join(t for who,t in excerpts if who=="p2"))
                self.assertIn("лодки акварелью"," ".join(t for who,t in excerpts if who=="p1"))
                self.assertLess(next(i for i,(_,t) in enumerate(excerpts) if "бумажный" in t),
                                next(i for i,(_,t) in enumerate(excerpts) if "акварелью" in t))
                wire=json.dumps(provider.payloads[-1],ensure_ascii=False)
                for secret in ("person@example.test","postmaster@example.test","876-54-32","мармеладных медведей","Тестовый выпуск"):
                    self.assertNotIn(secret,wire)
                self.assertNotIn("answers",second)
                self.assertEqual(len(result["horoscope"]["entries"]),2)

    def test_shared_scene_and_unambiguous_continuation_keep_their_roles(self):
        provider=Provider(final_memory=(
            "На кухне пахло корицей. Анна рисует лодки акварелью. Она разводит краски в блюдце. "
            "Борис мастерит бумажный трамвай."))
        nt.edit_answers(provider,issue(),reserve=lambda:None)
        data=provider.calls[-1][1]
        memory=next(block for block in data["newspaper"] if block["section"]=="memory")
        rows=[(row.get("id"), row["text"].lower()) for row in memory["excerpts"]]
        self.assertTrue(any(pid is None and "пахло корицей" in t for pid,t in rows))
        self.assertTrue(any(pid=="p1" and "блюдце" in t for pid,t in rows))
        for person in data["participants"]:
            self.assertNotIn("пахло корицей",str(person["facts"]))
        self.assertNotIn("блюдце",str(data["participants"][1]["facts"]))

    def test_evidence_must_match_meaningful_whole_words_of_own_article(self):
        from newspaper_horoscope import validate_response
        people=[{"id":"p1","name":"Люба","facts":["берёт трубку со второго раза","чай"]},
                {"id":"p2","name":"Вера","facts":["любит бумажный трамвай"]}]
        def response(evidence,text="Вам позвонят с такой новостью, что захочется тут же поставить чайник."):
            return {"entries":[{"id":"p1","text":text,"evidence":evidence},
                               {"id":"p2","text":"","evidence":""}]}
        for invalid in ("а","со","рубк","трубку со второго ра"):
            with self.subTest(evidence=invalid), self.assertRaises(ValueError):
                validate_response(response(invalid),people)
        self.assertIn("чайник",validate_response(response("чай"),people)[0]["text"])
        bad=response("со второго раза","Вам достанется бумажный трамвай прямо из школьной мастерской.")
        with self.assertRaises(ValueError):
            validate_response(bad,people)

    def test_provider_cannot_attribute_another_persons_evidence(self):
        provider=Provider("crosswire")
        result=nt.edit_answers(provider,issue(),reserve=lambda:None)
        first,second=result["horoscope"]["entries"]
        self.assertNotIn("Звёзды просят нарисовать",first["text"])
        self.assertNotIn("трамва", first["text"].lower())
        self.assertTrue(second["text"].startswith("Бумажный трамвай"),"a bad p1 must not erase a good p2")
        self.assertNotIn("evidence",second)
        self.assertNotIn("newspaper",result["horoscope"])

    def test_duplicate_names_and_incidental_witness_do_not_become_forecasts(self):
        body=issue(people="Саша\nСаша\nИра",hobbies="Саша — вышивает сов\nИра — рисует облака",
                   memory="Саша любит ракушки. Гоша часто рисует облака.")
        body["summarySlots"]={"hobbies":[1,2]}
        provider=Provider("malformed", final_memory="Саша коллекционирует чужие марки. Гоша играет на свирели.")
        result=nt.edit_answers(provider,body,reserve=lambda:None)
        second=provider.calls[-1][1]
        people=second["participants"]
        self.assertEqual([p["id"] for p in people],["p1","p2","p3"])
        self.assertFalse(people[0]["facts"])
        self.assertIn("вышивает сов",people[1]["facts"])
        self.assertNotIn("вышивает сов",people[2]["facts"])
        for p in people:
            self.assertNotRegex(str(p["facts"]),"марки|свирели|ракушки")
        wire=json.dumps(second,ensure_ascii=False)
        self.assertNotIn("Гоша",wire)
        self.assertNotIn("Саша",wire)
        rows=result["horoscope"]["entries"]
        self.assertEqual([(e["id"],e["name"]) for e in rows],[("p1","Саша"),("p2","Саша"),("p3","Ира")])
        self.assertNotRegex(rows[0]["text"].lower(),"марки|свирел|вышив|ракуш")

    def test_recoverable_failures_keep_all_entries_and_finished_copy(self):
        for fail in ("malformed","timeout","http_error"):
            with self.subTest(fail=fail):
                result=nt.edit_answers(Provider(fail),issue(),reserve=lambda:None)
                self.assertIn("акварелью",result["answers"]["memory"])
                self.assertEqual(["Анна","Борис"],[p["name"] for p in result["horoscope"]["entries"]])
                self.assertNotIn("ракушки",str(result["horoscope"]))

    def test_optional_call_never_bypasses_quota_or_delays_slow_main_edit(self):
        provider=Provider(); result=nt.edit_answers(provider,issue(),reserve=lambda:None,reserve_horoscope=lambda:False)
        self.assertEqual(len(provider.calls),1); self.assertEqual(len(result["horoscope"]["entries"]),2)
        provider=Provider()
        with patch.object(time,"monotonic",side_effect=[1000,1063]):
            result=nt.edit_answers(provider,issue(),reserve=lambda:None)
        self.assertEqual(len(provider.calls),1); self.assertEqual(len(result["horoscope"]["entries"]),2)

    def test_duplicates_and_omissions_keep_roster_slots_distinct(self):
        body=issue(people="Саша\nСаша\nИра",hobbies="Саша — вышивает сов\nИра — рисует облака",
                   memory="Саша собирает кубики. Ира рисует облака.")
        no_map=nt.horoscope_participants(body,body["answers"])
        self.assertFalse(no_map[0]["facts"]); self.assertFalse(no_map[1]["facts"])
        body["summarySlots"]={"hobbies":[1,2]}
        mapped=nt.horoscope_participants(body,body["answers"])
        self.assertFalse(mapped[0]["facts"]);self.assertEqual(mapped[1]["facts"],["вышивает сов"])
        body["summarySlots"]={"hobbies":[2,1]}
        self.assertFalse(nt.horoscope_participants(body,body["answers"])[1]["facts"])
        demo=nt.edit_answers(None,body,reserve=lambda:self.fail("demo request"),demo=True)
        self.assertEqual([p["id"] for p in demo["horoscope"]["entries"]],["p1","p2","p3"])

    def test_no_invented_subjects_or_contact_transmission(self):
        body=issue(hobbies="Анна — пишет на nobody@example.test\nБорис — звонит по 8 (900) 000-00-00",
                   memory="Егор делает утреннюю зарядку. Анна и Борис любят мороженое.")
        people=nt.horoscope_participants(body,body["answers"])
        self.assertEqual([p["facts"] for p in people],[[],[]])
        self.assertEqual([p["name"] for p in people],["Анна","Борис"])
        provider=Provider()
        result=nt._horoscope("christmas",people,provider,deadline=time.monotonic()+14)
        self.assertFalse(provider.calls)
        self.assertEqual(len(result["entries"]),2)

    def test_attribution_from_narrative_clauses_without_claiming_joint_actions(self):
        body=issue(hobbies="Анна — печёт пироги", memory=(
            "Каждую пятницу Анна складывает бумажных журавликов, а Борис печёт бублики. "
            "Анна и друзья варят компот. Борис сказал, что Егор рисует на снегу."))
        first,second=nt.horoscope_participants(body,body["answers"])
        self.assertIn("бумажных журавликов",str(first["facts"]))
        self.assertIn("бублики",str(second["facts"]))
        self.assertNotIn("компот",str(first["facts"]))
        self.assertNotIn("снегу",str(second["facts"]))

    def test_solo_and_legacy_demos_keep_one_actual_subject(self):
        raw={"name":"Тая","occasion":"Праздник","traits":"Лепит глиняные кружки.",
             "memory":"Егор играет на скрипке.","wish":"Счастья!","sender":"Борис"}
        for body in ({"edition":"christmas","answers":raw},
                     {"edition":"hogwarts","subject":"person","occasionType":"custom","answers":raw}):
            result=nt.edit_answers(None,body,reserve=lambda:self.fail("demo request"),demo=True)
            row,=result["horoscope"]["entries"]
            self.assertEqual(row["name"],"Тая")
            self.assertIn("кружк",row["text"])
            self.assertNotIn("Егор",row["text"]);self.assertNotIn("Борис",row["text"])

    def test_six_month_forecast_allows_a_hint_without_a_literal_overlap(self):
        from newspaper_horoscope import build_messages, validate_response
        detail="Часто не берёт трубку с первого раза."
        body={"edition":"christmas","subject":"person","occasionType":"custom",
              "answers":{"name":"Люба","occasion":"Праздник","traits":detail,
                         "wish":"Всего хорошего!","sender":"Внуки"}}
        people=nt.horoscope_participants(body,body["answers"])
        self.assertIn(detail,people[0]["facts"])
        forecast="Телефонные звонки принесут вам много радостных вестей."
        def record(text):
            return {"entries":[{"id":"p1","text":text,"evidence":"не берёт трубку с первого раза"}]}
        self.assertIn("ближайшие полгода",build_messages("christmas",people)[0]["content"])
        self.assertEqual(validate_response(record(forecast),people)[0]["text"],forecast)
        for rejected in ("В этом выпуске есть добрая примета, которая сулит хорошие вести.",
                         "Завтра по телефону придёт хорошая новость.",
                         "Вы часто не берёт трубку с первого раза, но скоро получите приятную новость."):
            with self.subTest(rejected=rejected), self.assertRaises(ValueError):
                validate_response(record(rejected),people)
        for theme in nt.EDITORIAL_VOICES:
            with self.subTest(theme=theme):
                local=nt.edit_answers(None,{**body,"edition":theme},reserve=lambda:None,demo=True)
                entry,=local["horoscope"]["entries"]
                self.assertIn("вест",entry["text"])
                self.assertNotIn("трубку",entry["text"])
                self.assertNotIn("первого раза",entry["text"])
                self.assertFalse(any(x in entry["text"].lower() for x in ("этом выпуске","сегодня","завтра","ближайший вечер")))


    def test_namesakes_keep_their_own_hobbies_and_blank_slot(self):
        for theme in nt.EDITORIAL_VOICES:
            body=issue(theme,people="Саша\nСаша\nЛена",hobbies="Саша — любит читать книги\nСаша — рисует акварелью",memory="Встреча в парке.")
            body["summarySlots"]={"hobbies":[0,1]}
            rows=nt.local_edition(body)["horoscope"]["entries"]
            self.assertEqual([x["name"] for x in rows],["Саша","Саша","Лена"])
            self.assertRegex(rows[0]["text"],"книг|чтени|страниц")
            self.assertNotRegex(rows[0]["text"],"акварел")
            self.assertRegex(rows[1]["text"],"акварел")
            self.assertNotRegex(rows[2]["text"],"акварел|книг|чтени")

    def test_common_interests_and_dislikes(self):
        for theme in nt.EDITORIAL_VOICES:
            body=issue(theme,hobbies="Анна — любит читать книги\nБорис — любит читать книги",memory="Встреча в парке.")
            one,two=nt.local_edition(body)["horoscope"]["entries"]
            self.assertNotEqual(one["text"],two["text"])
            self.assertTrue(all("книг" in row["text"] for row in (one,two)))
            body["answers"]["hobbies"]="Анна — не любит книги, но рисует акварелью\nБорис — любит читать книги"
            self.assertIn("акварел",nt.local_edition(body)["horoscope"]["entries"][0]["text"])

    def test_book_and_phone_are_joined_only_for_their_owner(self):
        for theme in nt.EDITORIAL_VOICES:
            body=issue(theme, hobbies="Анна — увлечена чтением\nБорис — рисует акварелью",
                       memory="Анна редко берёт телефон. Борис собирает открытки.")
            one,two=nt.local_edition(body)["horoscope"]["entries"]
            self.assertRegex(one["text"],"книгу")
            self.assertRegex(one["text"],"звонит")
            self.assertNotRegex(two["text"],"телефон|книг")
            self.assertRegex(two["text"],"акварел")
            solo={"edition":theme, "subject":"person","occasionType":"custom",
                  "answers":{"name":"Бабушка","occasion":"Праздник","traits":"Увлечена чтением и редко берёт телефон.",
                             "wish":"Всего хорошего!","sender":"Внуки"}}
            self.assertIn("закладка",nt.local_edition(solo)["horoscope"]["entries"][0]["text"])

    def test_forecast_library_wire_is_independent_of_order(self):
        from unittest.mock import Mock
        data=issue(hobbies="Анна — любит читать книги\nБорис — собирает модели трамваев",
                   memory="Анна коллекционирует лиловые конверты.")
        client=Mock()
        entries=[dict(id=k,text="",evidence="") for k in nt._CARDS]
        entries[0].update(text="Однажды на полях книги вы заметите добрый знак от прежнего читателя.",evidence="книги")
        client.request.return_value=answer({"entries":entries})
        client.request.return_value["choices"][0]["finish_reason"]="stop"
        library=nt.ForecastLibrary(client)
        result=library.apply(data,nt.local_edition(data),lambda:True)
        self.assertIn("полях",result["horoscope"]["entries"][0]["text"])
        self.assertIn("трамва",result["horoscope"]["entries"][1]["text"])
        library.apply(data,nt.local_edition(data),lambda:True)
        self.assertEqual(client.request.call_count,1)
        self.assertEqual(client.request.call_args.kwargs["timeout"],nt.PREVIEW_FORECAST_TIMEOUT)
        self.assertLess(nt.PREVIEW_FORECAST_TIMEOUT,nt.TEXT_PIPELINE_BUDGET)
        payload=client.request.call_args.args[1]
        self.assertNotRegex(json.dumps(payload,ensure_ascii=False),"Анна|Борис|конверт|трамва")
        other=issue(people="Мария\nСвета",hobbies="Мария — рисует акварелью",memory="Света пьёт чай.")
        nt.ForecastLibrary(client).apply(other,nt.local_edition(other),lambda:True)
        self.assertEqual(payload,client.request.call_args.args[1])
        for failure in (TimeoutError(),answer({"entries":[]}),{"choices":None}):
            broken=Mock()
            broken.request.side_effect=[failure]
            lib=nt.ForecastLibrary(broken)
            for _ in range(2):
                self.assertEqual(lib.apply(data,nt.local_edition(data),lambda:True),nt.local_edition(data))
            self.assertEqual(broken.request.call_count,1)


if __name__=="__main__":
    unittest.main(verbosity=2)
